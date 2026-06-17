# EMC-FFmpeg

AWS Elemental MediaConvert의 **`JobSettings`**를 실행 가능한 **FFmpeg 커맨드 목록**으로 변환합니다.

AWS API에 보내는 것과 동일한 MediaConvert `CreateJob` 요청 JSON을 입력하면, 그 잡을 로컬에서 재현하는 `ffmpeg` 명령들을 만들어 줍니다. AWS 계정도, MediaConvert 엔드포인트도, S3 왕복도 필요 없습니다. MediaConvert 스타일의 트랜스코딩을 자체 인프라에서 돌리거나, 잡이 실제로 무엇을 하는지 미리 점검(dry-run)하거나, MediaConvert에서 자체 호스팅 FFmpeg 워커로 잡을 이전할 때 사용합니다.

```
AWS MediaConvert JobSettings  ──▶  convertJob()  ──▶  [ ffmpeg … , ffmpeg … ]
```

## 특징

- **순수하고 동기적인 코어.** `convertJob()`은 I/O를 전혀 하지 않으며 완전히 결정적입니다 — 같은 설정을 넣으면 항상 같은 커맨드가 나옵니다. 테스트, 캐싱, 추론이 쉽습니다.
- **완전한 필드 커버리지.** `JobSettings`에서 도달 가능한 **1,200개**의 모든 필드가 *handled*(FFmpeg로 매핑됨) 또는 *unsupported*(FFmpeg에 대응 기능 없음) 중 하나로 분류되어 있습니다. 분류되지 않은 필드가 하나라도 있으면 커버리지 게이트가 빌드를 실패시킵니다 — 조용히 누락되는 부분이 없습니다.
- **정직한 경고.** 정확히 재현할 수 없는 항목(다운그레이드된 코덱, 근사 처리된 필터, 미지원 기능)은 조용히 버려지지 않고 구조화된 `ConversionWarning`으로 보고됩니다.
- **선택적 프로빙으로 정밀도 향상.** 입력에 대해 먼저 `ffprobe`를 실행하면 변환기가 정밀 모드로 전환됩니다: fps 정확도 기반 타임코드 계산, 임베디드 시작 타임코드, 이어 붙이기(stitching) 전 혼합 입력의 자동 컨폼(conform), 오디오 없는 입력에 대한 무음 삽입, SDR/HDR 인식 색상 변환, 측정 기반(선형) 라우드니스 정규화를 사용합니다.
- **충분한 검증.** 285개의 단위 테스트와 실제 사례 기반 회귀 테스트 스위트를 갖추고 있습니다.

## FFmpeg로의 매핑

하나의 MediaConvert 잡은 여러 출력 그룹으로 펼쳐질 수 있고, 각 그룹은 여러 출력과 여러 패스를 가질 수 있습니다. `convertJob()`은 필요한 FFmpeg 호출마다 하나씩 `FfmpegCommand`를 반환합니다:

```ts
interface FfmpegCommand {
  args: string[];          // argv, child_process.spawn()에 바로 사용 가능
  command: string;         // 셸 이스케이프된 한 줄, 복사·붙여넣기 가능
  description: string;     // 예: "File group output 1 (pass 1/2)"
  groupIndex: number;      // 속한 OutputGroup 인덱스
  pass?: { num: number; total: number };  // 멀티패스 인코딩일 때 존재
  preCreateDirs?: string[];                // 실행 전 mkdir -p 해야 하는 디렉터리
}
```

## 설치

**Node.js ≥ 24**와 **pnpm**이 필요합니다. 생성된 커맨드를 실제로 *실행*하려면 `ffmpeg`/`ffprobe`가 `PATH`에 있어야 합니다(또는 경로를 명시). 커맨드를 *생성*하는 데는 필요 없습니다.

```bash
pnpm install
```

## 빠른 시작

```ts
import { convertJob } from 'emc-ffmpeg';

const job = {
  Settings: {
    Inputs: [{ FileInput: 's3://bucket/source.mov' }],
    OutputGroups: [
      {
        OutputGroupSettings: {
          Type: 'FILE_GROUP_SETTINGS',
          FileGroupSettings: { Destination: 's3://bucket/out/' },
        },
        Outputs: [
          {
            ContainerSettings: { Container: 'MP4' },
            VideoDescription: {
              CodecSettings: { Codec: 'H_264', H264Settings: { Bitrate: 5_000_000 } },
            },
            AudioDescriptions: [
              { CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 128_000, SampleRate: 48_000 } } },
            ],
          },
        ],
      },
    ],
  },
};

const { commands, warnings } = convertJob(job, {
  // S3 입력을 로컬 파일로 매핑하고 출력은 ./out 에 기록
  inputOverrides: ['/media/source.mov'],
  destinationDir: './out',
});

for (const w of warnings) console.warn(`[${w.code}] ${w.path}: ${w.message}`);

for (const cmd of commands) {
  console.log(cmd.description);
  console.log(cmd.command);
}
```

`child_process`로 생성된 커맨드 실행하기(`preCreateDirs`를 먼저 생성):

```ts
import { spawnSync, execSync } from 'node:child_process';

for (const cmd of commands) {
  for (const dir of cmd.preCreateDirs ?? []) execSync(`mkdir -p ${dir}`);
  spawnSync(cmd.args[0], cmd.args.slice(1), { stdio: 'inherit' });
}
```

## 프로빙으로 정밀도 높이기

프로빙은 명시적이고 선택적인 비동기 사전 단계입니다(이를 통해 `convertJob`은 동기·순수 상태를 유지합니다). 입력을 프로빙한 뒤, 그 결과를 `inputProbes`로 다시 넘겨 줍니다:

```ts
import { convertJob, probeJobInputs } from 'emc-ffmpeg';

const inputProbes = await probeJobInputs(job.Settings, {
  inputOverrides: ['/media/source.mov'],
  // measureLoudness는 기본값 true — 각 입력의 오디오를 한 번 디코딩해
  // 변환기가 측정 기반(선형) loudnorm을 내보내 MediaConvert와 동일하게 맞춥니다.
});

const { commands, warnings } = convertJob(job, {
  inputOverrides: ['/media/source.mov'],
  destinationDir: './out',
  inputProbes,
});
```

프로브가 있으면 변환기는 실제 소스 메타데이터를 사용합니다: fps 정확도 기반 타임코드 →
초 단위 계산, 임베디드 시작 타임코드, 이어 붙이기 전 혼합 입력 컨폼, 오디오 없는 입력의
무음 삽입, SDR/HDR 인식 색상 처리.

## API

모든 export는 패키지 진입점(`src/index.ts`)에서 제공됩니다:

| Export | 설명 |
| --- | --- |
| `convertJob(job, options?)` | `CreateJob` 요청(또는 `{ Settings }`)을 변환. `{ commands, warnings }` 반환. |
| `convertJobSettings(settings, options?)` | 순수 `JobSettings` 객체를 변환. |
| `probeJobInputs(settings, options?)` | 비동기. 모든 입력에 대해 `ffprobe`(+선택적 라우드니스 측정) 실행. `Settings.Inputs`에 정렬된 `(InputProbe \| null)[]` 반환. |
| `probeFile(url, ffprobePath?)` | 비동기. 단일 파일을 `InputProbe`로 프로빙. |
| `parseProbe(json, url)` | 원시 `ffprobe -print_format json` 출력을 `InputProbe`로 정규화. |
| `hlsVariantSuffix(nameModifier)` | 출력 `NameModifier`로부터 HLS variant 플레이리스트 접미사 도출. |
| `fullRegistry` | 전체 필드 커버리지 맵(필드별 `handled` / `unsupported`). |

### `ConvertOptions`

| 옵션 | 기본값 | 용도 |
| --- | --- | --- |
| `ffmpegPath` | `"ffmpeg"` | 생성되는 argv에서 사용할 FFmpeg 바이너리. |
| `destinationDir` | `"."` | S3 목적지 접두사를 대체할 로컬 디렉터리. |
| `inputOverrides` | `[]` | `Inputs[i].FileInput`을 인덱스별로 로컬 경로로 교체. |
| `assumeFramerate` | `30` | 소스 fps를 모를 때 `HH:MM:SS:FF` 타임코드 계산에 쓰는 프레임레이트(입력별로 `inputProbes`가 우선). |
| `nullDevice` | `"/dev/null"` | 2-패스의 1패스 커맨드용 null 싱크. |
| `overwrite` | `true` | `-y` 출력. |
| `filterThreads` | — | `-filter_threads` / `-filter_complex_threads` 고정(FFmpeg가 이미 자동 산정). |
| `inputProbes` | `[]` | `probeJobInputs`의 `ffprobe` 결과(입력 인덱스별). |

Export 타입: `ConversionResult`, `ConversionWarning`, `WarningCode`(`'unsupported' | 'partial' | 'note'`), `ConvertOptions`, `FfmpegCommand`, `InputProbe`, `ProbedVideo`, `ProbedAudio`, `ProbedSubtitle`.

## 지원 범위

**출력 그룹** — `FILE`, `HLS`, `DASH ISO`, `CMAF`, `MS Smooth`.

**컨테이너** — MP4, MOV, M2TS, M3U8, MXF, WEBM, MPD, CMFC, F4V, ISMV, OGG, Y4M, GIF, RAW.

**비디오 코덱** — H.264, H.265, MPEG-2, ProRes, AV1, AVC-Intra, VP8, VP9, VC3(DNxHD/HR), XAVC, Uncompressed, GIF, Frame Capture, Passthrough. 2-패스 인코딩(generic, x265, libvpx)을 대역폭 절감 튜닝을 포함해 처리합니다.

**오디오 코덱** — AAC, AC3, EAC3, EAC3 Atmos(→ eac3 폴백), AC4(→ eac3 폴백), AIFF, FLAC, MP2, MP3, Opus, Vorbis, WAV, Passthrough.

**입력** — 입력 클리핑(`-ss`/`-to`)과 `concat`을 통한 이어 붙이기, 오디오/자막/비디오 셀렉터, 오디오 셀렉터 그룹, 프로그램 번호 선택, 비디오 제너레이터(lavfi color/anullsrc), crop/position, 디블록/디노이즈 및 고급 입력 필터, 이미지 인서터 및 비디오 오버레이, 입력 스캔 타입 처리.

**자막** — 사이드카 텍스트 출력(SRT/WebVTT/TTML/IMSC), 먹싱된 자막 스트림(예: DVB-Sub), `subtitles=` 필터를 통한 `BURN_IN`, 임베디드 608/708 패스스루.

**잡 레벨** — 타임코드 설정(embedded / zero-based / specified start), 3D LUT 색상 변환, 모션 이미지 인서터, SDR↔HDR 색상 처리.

### 의도적으로 미지원

FFmpeg에 대응 기능이 없는 항목은 실패시키지 않고 `unsupported` 경고로 보고합니다 — 예: KMS 암호화 소스 복호화, IMF 보조 패키지, Dolby Vision 스튜디오 메타데이터 XML, TAMS 엔드포인트, 서버 측 프리셋 참조, 프레임 단위 품질 지표 리포팅.

## 동작 원리

```
convertJobSettings(settings, options)
  │
  ├─ 1. walkUnsupported()  — 존재하지만 미지원인 모든 필드에 대해 레지스트리 기반 경고
  ├─ 2. SourcePlan         — 입력을 한 번 계획(셀렉터, 클리핑, 이어 붙이기)
  ├─ 3. jobLevelVideoFilters — 3D LUT, 모션 이미지 인서터
  └─ 4. OutputGroup마다 → buildOutputGroup() → FfmpegCommand[]
```

- **`CommandBuilder`**(`src/build/context.ts`)는 `-i` 입력과 `filter_complex` 체인을 누적한 뒤 각 출력을 조립합니다 — 2-패스 인코딩을 1패스(null 싱크)와 2패스 커맨드로 분리하고, 특정 패스가 사용하지 않는 필터 체인을 제거하는 것까지 포함합니다.
- **커버리지 레지스트리**(`src/registry/`)가 단일 진실 공급원입니다: 각 빌더 모듈은 자신이 담당하는 SDK 필드를 분류한 `coverage` 조각을 export합니다. `fullRegistry`가 이를 집계하고, `walkUnsupported`가 실제 잡을 이에 대조해 경고를 발생시킵니다.
- 필드 그래프는 AWS SDK 타입 정의에서 `coverage/fields.json`으로 추출되며, 커버리지 게이트가 레지스트리에 누락되거나 오래된(stale) 항목 없이 **모든** 필드가 분류되었는지 검증합니다.

## 프로젝트 구조

```
src/
  index.ts              # 공개 진입점 (re-export)
  job.ts → build/job.ts # 최상위 파이프라인 (convertJob / convertJobSettings)
  probe.ts              # ffprobe 실행기 + InputProbe 정규화
  types.ts              # 공개 타입 (FfmpegCommand, ConvertOptions, …)
  registry/             # 커버리지 모델 + 런타임 "unsupported" 워커
  build/
    context.ts          # JobContext, CommandBuilder, 타임코드/셸 헬퍼
    inputs.ts           # SourcePlan: 셀렉터, 클리핑, 이어 붙이기, 오버레이
    output-group.ts     # OutputGroup 디스패치 + 출력별 스트림 수집
    video.ts, audio.ts, captions.ts, job-level.ts
    groups/             # file / hls / dash / cmaf / mss 조립기
    containers/         # ContainerSettings → 먹서 args + 확장자
    codecs/video|audio/ # 코덱당 모듈 하나 (빌더 + 커버리지)
    filters/            # 오버레이, 이미지 인서터, 색공간, 전처리기
commands/
  fields.ts             # SDK에서 coverage/fields.json + enums.json 재생성
  coverage.ts           # 커버리지 게이트 (handled vs unsupported vs uncovered)
coverage/               # 생성된 필드 그래프 + enum 테이블
tests/                  # vitest 스위트 (기능별 + 실제 사례 회귀)
```

## 개발

```bash
pnpm test       # vitest 스위트 실행
pnpm coverage   # 커버리지 게이트 — 분류되지 않은 JobSettings 필드가 있으면 실패
pnpm fields     # AWS SDK 타입에서 coverage/fields.json + enums.json 재생성
```

TypeScript(ESM, `tsconfig.json`의 path alias)로 작성되었고, ESLint로 린트하고 Prettier(작은따옴표, 140열)로 포맷합니다. 개발 중에는 `tsx`로 도구를 직접 실행하며, 별도의 빌드 단계는 없습니다.

`@aws-sdk/client-mediaconvert` 버전이 바뀌면 `pnpm fields`로 필드 그래프를 갱신한 뒤 `pnpm coverage`를 실행해 새로 추가되어 분류가 필요한 필드를 확인하세요.
