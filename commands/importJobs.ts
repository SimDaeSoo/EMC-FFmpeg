/**
 * Fetch real MediaConvert jobs (and the media they reference) to build a local
 * corpus for testing the JobSettings → ffmpeg conversion against production data.
 *
 * Each run, starting from the cursor saved by the previous run (or a lookback
 * window on the first run), this:
 *   1. Lists MediaConvert jobs in AWS_DEFAULT_REGION created after the cursor.
 *   2. Re-checks jobs that were still in progress on a previous run.
 *   3. For every job that reached COMPLETE:
 *        - writes the request JobSettings to  JOB_BASE_DIR/<jobId>/job.json
 *        - downloads every input  S3 object to JOB_BASE_DIR/<jobId>/inputs/...
 *        - downloads every output S3 object to JOB_BASE_DIR/<jobId>/outputs/...
 *      All downloads go through CloudFront (signed URLs). Input objects are read
 *      straight from the job's S3 references; output objects are enumerated with
 *      S3 ListObjectsV2 under each output group's Destination prefix.
 *   4. Skips (records as "ignored") any job that has no inputs OR no outputs.
 *
 * Resumability: a job is downloaded into a temporary directory and only moved to
 * its final JOB_BASE_DIR/<jobId> location once every file has arrived, so an
 * interrupted run leaves no half-populated job directory. Completed work is
 * recorded in JOB_BASE_DIR/state.json and never repeated.
 *
 *   pnpm fetch
 *
 * Environment (.env):
 *   AWS_DEFAULT_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
 *   CLOUD_FRONT_PUBLIC_KEY_ID    Secrets Manager secret id holding the CloudFront key-pair id
 *   CLOUD_FRONT_PRIVATE_KEY_ID   Secrets Manager secret id holding the CloudFront private key (PEM)
 *   CLOUD_FRONT_DOMAIN           e.g. https://cdn.example.com
 *   JOB_BASE_DIR                where job corpora and state.json are written
 *   AWS_MEDIA_CONVERT_ENDPOINT   account-specific MediaConvert endpoint
 *   IMPORT_JOB_FETCH_SINCE_DAYS             first-run lookback window in days (default 30)
 *   FETCH_CONCURRENCY            number of jobs to process in parallel (default 4)
 *   FETCH_QUEUE_PREFIX           only process jobs whose queue name starts with this
 *                                (default "N-VIMS-Production")
 */
import { ListJobsCommand, MediaConvertClient, type Job } from '@aws-sdk/client-mediaconvert';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { getSignedUrl } from '@aws-sdk/cloudfront-signer';
import 'dotenv/config';
import { createWriteStream, existsSync } from 'fs';
import { mkdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

// ---- environment -----------------------------------------------------------

function requireEnvironmentVariable(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const awsRegion = requireEnvironmentVariable('AWS_DEFAULT_REGION');
const cloudFrontDomain = requireEnvironmentVariable('CLOUD_FRONT_DOMAIN').replace(/\/+$/, '');
const fileBaseDirectory = requireEnvironmentVariable('JOB_BASE_DIR');
const firstRunLookbackDays = Number(process.env.IMPORT_JOB_FETCH_SINCE_DAYS ?? '30');
const jobConcurrency = Math.max(1, Number(process.env.FETCH_CONCURRENCY ?? '4'));
// Only process jobs whose queue name starts with this prefix (e.g. matches
// "N-VIMS-Production" and "N-VIMS-Production-Default").
const queueNamePrefix = process.env.FETCH_QUEUE_PREFIX ?? 'N-VIMS-Production';

// CLOUD_FRONT_PUBLIC_KEY_ID / CLOUD_FRONT_PRIVATE_KEY_ID are Secrets Manager
// secret ids; the actual key-pair id and private key are fetched at startup
// (see resolveCloudFrontCredentials) and held here for signing.
const cloudFrontKeyPairIdSecretId = requireEnvironmentVariable('CLOUD_FRONT_PUBLIC_KEY_ID');
const cloudFrontPrivateKeySecretId = requireEnvironmentVariable('CLOUD_FRONT_PRIVATE_KEY_ID');
let cloudFrontKeyPairId = '';
let cloudFrontPrivateKey = '';

// ---- state (JOB_BASE_DIR/state.json) --------------------------------------

type JobOutcome = 'completed' | 'ignored';

interface FetchState {
  // ISO timestamp of the newest job CreatedAt we have already advanced past.
  cursorCreatedAt: string | null;
  // Per-job record so finished work is never repeated.
  jobs: Record<string, { outcome: JobOutcome; reason?: string; updatedAt: string }>;
}

const stateFilePath = join(fileBaseDirectory, 'state.json');

async function loadState(): Promise<FetchState> {
  try {
    const contents = await readFile(stateFilePath, 'utf8');
    const parsed = JSON.parse(contents) as Partial<FetchState>;
    return { cursorCreatedAt: parsed.cursorCreatedAt ?? null, jobs: parsed.jobs ?? {} };
  } catch {
    return { cursorCreatedAt: null, jobs: {} };
  }
}

// Serialize writes so concurrent jobs never interleave into a corrupt file.
let pendingStateSave: Promise<void> = Promise.resolve();
function saveState(state: FetchState): Promise<void> {
  pendingStateSave = pendingStateSave.then(async () => {
    await mkdir(fileBaseDirectory, { recursive: true });
    await writeFile(stateFilePath, JSON.stringify(state, null, 2) + '\n');
  });
  return pendingStateSave;
}

function recordOutcome(state: FetchState, jobId: string, outcome: JobOutcome, reason?: string): void {
  state.jobs[jobId] = { outcome, reason, updatedAt: new Date().toISOString() };
}

// ---- AWS clients -----------------------------------------------------------

const s3Client = new S3Client({ region: awsRegion });
const secretsManagerClient = new SecretsManagerClient({ region: awsRegion });

const mediaConvertEndpoint = requireEnvironmentVariable('AWS_MEDIA_CONVERT_ENDPOINT');

/** MediaConvert uses an account-specific endpoint, supplied via the environment. */
function createMediaConvertClient(): MediaConvertClient {
  return new MediaConvertClient({ region: awsRegion, endpoint: mediaConvertEndpoint });
}

/** Load the CloudFront key-pair id and private key from Secrets Manager into the
 *  module-level holders used by buildSignedCloudFrontUrl. */
async function resolveCloudFrontCredentials(): Promise<void> {
  const [keyPairIdSecret, privateKeySecret] = await Promise.all([
    secretsManagerClient.send(new GetSecretValueCommand({ SecretId: cloudFrontKeyPairIdSecretId })),
    secretsManagerClient.send(new GetSecretValueCommand({ SecretId: cloudFrontPrivateKeySecretId })),
  ]);
  const keyPairId = keyPairIdSecret.SecretString;
  const privateKey = privateKeySecret.SecretString?.replace(/\\n/g, '\n');
  if (!keyPairId) {
    console.error(`Secret ${cloudFrontKeyPairIdSecretId} has no SecretString (CloudFront key-pair id).`);
    process.exit(1);
  }
  if (!privateKey || !/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(privateKey)) {
    console.error(`Secret ${cloudFrontPrivateKeySecretId} does not contain a PEM private key.`);
    process.exit(1);
  }
  cloudFrontKeyPairId = keyPairId;
  cloudFrontPrivateKey = privateKey;
}

// ---- S3 / CloudFront helpers ----------------------------------------------

interface S3Location {
  bucket: string;
  key: string;
}

function parseS3Uri(uri: string): S3Location | null {
  const match = uri.match(/^s3:\/\/([^/]+)\/?(.*)$/i);
  if (!match) return null;
  return { bucket: match[1], key: match[2] };
}

/** Build a CloudFront signed URL for an S3 object key, valid for one hour. */
function buildSignedCloudFrontUrl(objectKey: string): string {
  const encodedPath = objectKey
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  return getSignedUrl({
    url: `${cloudFrontDomain}/${encodedPath}`,
    keyPairId: cloudFrontKeyPairId,
    privateKey: cloudFrontPrivateKey,
    dateLessThan: expiresAt,
  });
}

/** Download one object to a local path, creating parent directories. Tries the
 *  CloudFront CDN first and falls back to a direct S3 GetObject when the CDN
 *  cannot serve it (e.g. objects in a bucket the distribution does not front). */
async function downloadObject(bucket: string, objectKey: string, destinationPath: string): Promise<void> {
  await mkdir(dirname(destinationPath), { recursive: true });

  const signedUrl = buildSignedCloudFrontUrl(objectKey);
  const cdnResponse = await fetch(signedUrl);
  if (cdnResponse.ok && cdnResponse.body) {
    await pipeline(Readable.fromWeb(cdnResponse.body), createWriteStream(destinationPath));
    return;
  }

  // CDN could not serve it — read straight from S3 with our credentials.
  const s3Response = await s3Client.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey }));
  if (!s3Response.Body) {
    throw new Error(
      `Download failed: CDN ${cdnResponse.status} ${cdnResponse.statusText} and S3 returned no body for s3://${bucket}/${objectKey}`,
    );
  }
  await pipeline(s3Response.Body as Readable, createWriteStream(destinationPath));
}

/** Enumerate every object key under an s3:// prefix using ListObjectsV2. */
async function listObjectsUnderPrefix(location: S3Location): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const response = await s3Client.send(
      new ListObjectsV2Command({
        Bucket: location.bucket,
        Prefix: location.key,
        ContinuationToken: continuationToken,
      }),
    );
    for (const object of response.Contents ?? []) {
      // Skip "directory" placeholder keys that end in a slash.
      if (object.Key && !object.Key.endsWith('/')) keys.push(object.Key);
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

// ---- gathering a job's inputs and outputs ----------------------------------

/** Recursively collect every distinct s3:// URI referenced as an INPUT anywhere
 *  in the job settings: file inputs, caption sources, audio, AND inserted images
 *  / overlays — which live in VideoPreprocessors.ImageInserter inside each output,
 *  so the whole Settings tree must be walked. Output group Destination prefixes
 *  are the only output-side s3:// strings present in Settings (resolved output
 *  object keys are not), so subtracting them leaves exactly the inputs. */
function collectInputS3Uris(job: Job): string[] {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (/^s3:\/\//i.test(value)) found.add(value);
    } else if (Array.isArray(value)) {
      for (const element of value) visit(element);
    } else if (value && typeof value === 'object') {
      for (const nestedValue of Object.values(value)) visit(nestedValue);
    }
  };
  visit(job.Settings ?? {});
  for (const destination of collectOutputDestinations(job)) found.delete(destination);
  return [...found];
}

/** Collect the Destination prefix from every output group. */
function collectOutputDestinations(job: Job): string[] {
  const destinations = new Set<string>();
  for (const outputGroup of job.Settings?.OutputGroups ?? []) {
    const groupSettings = outputGroup.OutputGroupSettings;
    const destination =
      groupSettings?.FileGroupSettings?.Destination ??
      groupSettings?.HlsGroupSettings?.Destination ??
      groupSettings?.DashIsoGroupSettings?.Destination ??
      groupSettings?.MsSmoothGroupSettings?.Destination ??
      groupSettings?.CmafGroupSettings?.Destination;
    if (destination) destinations.add(destination);
  }
  return [...destinations];
}

interface DownloadPlanEntry {
  bucket: string;
  key: string;
  localPath: string;
}

/** Build the full list of files to download for a job, or null if the job has
 *  no inputs or no outputs (in which case it must be ignored). */
async function buildDownloadPlan(job: Job, jobTemporaryDirectory: string): Promise<DownloadPlanEntry[] | null> {
  // Inputs come straight from the job's explicit s3:// references.
  const inputEntries: DownloadPlanEntry[] = [];
  for (const inputUri of collectInputS3Uris(job)) {
    const location = parseS3Uri(inputUri);
    if (!location || !location.key) continue;
    inputEntries.push({
      bucket: location.bucket,
      key: location.key,
      localPath: join(jobTemporaryDirectory, 'inputs', location.bucket, location.key),
    });
  }

  // Outputs are enumerated from S3 under each output group's destination prefix.
  const outputEntries: DownloadPlanEntry[] = [];
  for (const destination of collectOutputDestinations(job)) {
    const prefix = parseS3Uri(destination);
    if (!prefix) continue;
    for (const key of await listObjectsUnderPrefix(prefix)) {
      outputEntries.push({
        bucket: prefix.bucket,
        key,
        localPath: join(jobTemporaryDirectory, 'outputs', prefix.bucket, key),
      });
    }
  }

  if (inputEntries.length === 0 || outputEntries.length === 0) return null;
  return [...inputEntries, ...outputEntries];
}

// ---- processing a single job -----------------------------------------------

async function processJob(job: Job, state: FetchState): Promise<void> {
  const jobId = job.Id!;
  const finalDirectory = join(fileBaseDirectory, jobId);
  const temporaryDirectory = join(fileBaseDirectory, `.tmp-${jobId}`);

  // Already on disk from a previous run (the directory only exists after a fully
  // completed atomic move), even if state.json was deleted — skip re-downloading.
  if (existsSync(finalDirectory)) {
    recordOutcome(state, jobId, 'completed', 'already present on disk');
    console.log(`  ${jobId}: skipped (already present on disk)`);
    return;
  }

  const downloadPlan = await buildDownloadPlan(job, temporaryDirectory);
  if (!downloadPlan) {
    recordOutcome(state, jobId, 'ignored', 'no inputs or no outputs');
    console.log(`  ${jobId}: ignored (no inputs or no outputs)`);
    return;
  }

  // Start each job from a clean temporary directory so a previously interrupted
  // attempt never leaves stale files behind.
  await rm(temporaryDirectory, { recursive: true, force: true });
  await mkdir(temporaryDirectory, { recursive: true });

  await writeFile(join(temporaryDirectory, 'job.json'), JSON.stringify(job.Settings, null, 2) + '\n');

  console.log(`  ${jobId}: downloading ${downloadPlan.length} file(s)...`);
  try {
    for (const entry of downloadPlan) {
      await downloadObject(entry.bucket, entry.key, entry.localPath);
    }
  } catch (error) {
    // A missing/unreachable file means this job's media is incomplete — ignore
    // it (per the "skip if any input or output is absent" rule) and move on
    // rather than aborting the whole run.
    await rm(temporaryDirectory, { recursive: true, force: true });
    const reason = error instanceof Error ? error.message : String(error);
    recordOutcome(state, jobId, 'ignored', reason);
    console.log(`  ${jobId}: ignored (${reason})`);
    return;
  }

  // Atomically publish: replace any existing job directory with the fully
  // populated temporary one.
  await rm(finalDirectory, { recursive: true, force: true });
  await rename(temporaryDirectory, finalDirectory);

  recordOutcome(state, jobId, 'completed');
  console.log(`  ${jobId}: completed -> ${finalDirectory}`);
}

// ---- listing jobs newer than the cursor ------------------------------------

async function listJobsSinceCursor(mediaConvertClient: MediaConvertClient, lowerBound: Date): Promise<Job[]> {
  const collected: Job[] = [];
  let nextToken: string | undefined;

  // MediaConvert returns jobs newest-first; stop paginating once we cross the
  // lower bound (the later of the saved cursor and the lookback window). Only
  // COMPLETE jobs are requested — they are the only ones with usable outputs.
  outer: do {
    const response = await mediaConvertClient.send(
      new ListJobsCommand({ Status: 'COMPLETE', Order: 'DESCENDING', MaxResults: 20, NextToken: nextToken }),
    );
    for (const job of response.Jobs ?? []) {
      if (!job.CreatedAt || job.CreatedAt.getTime() <= lowerBound.getTime()) break outer;
      collected.push(job);
    }
    nextToken = response.NextToken;
  } while (nextToken);

  // Oldest-first so the cursor advances monotonically as we go.
  return collected.reverse();
}

/** Run `worker` over `items` with at most `limit` in flight at once. */
async function runWithConcurrency<Item>(items: Item[], limit: number, worker: (item: Item) => Promise<void>): Promise<void> {
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      await worker(items[currentIndex]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
}

/** True when the job's queue name (the part after "queues/" in its ARN) starts
 *  with the configured prefix. */
function jobQueueMatches(job: Job): boolean {
  const queueName = job.Queue?.split('/').pop() ?? '';
  return queueName.startsWith(queueNamePrefix);
}

// ---- main ------------------------------------------------------------------

async function main(): Promise<void> {
  await resolveCloudFrontCredentials();
  const state = await loadState();
  const mediaConvertClient = createMediaConvertClient();

  const lookbackStart = new Date(Date.now() - firstRunLookbackDays * 24 * 60 * 60 * 1000);
  const cursorDate = state.cursorCreatedAt ? new Date(state.cursorCreatedAt) : null;
  const lowerBound = cursorDate && cursorDate > lookbackStart ? cursorDate : lookbackStart;

  console.log(`Region ${awsRegion} — fetching COMPLETE jobs created after ${lowerBound.toISOString()}`);

  const newJobs = await listJobsSinceCursor(mediaConvertClient, lowerBound);
  // Only jobs from the target queue(s), and not already resolved on a prior run.
  const jobsToProcess = newJobs.filter((job) => job.Id && jobQueueMatches(job) && !state.jobs[job.Id]);
  console.log(
    `Found ${newJobs.length} new job(s); processing ${jobsToProcess.length} from queue "${queueNamePrefix}*" with concurrency ${jobConcurrency}.`,
  );

  // Process jobs in parallel; each records its own outcome, and we persist state
  // after every job so progress survives an interruption.
  await runWithConcurrency(jobsToProcess, jobConcurrency, async (job) => {
    await processJob(job, state);
    await saveState(state);
  });

  // Advance the cursor only after every job in this batch has resolved, so an
  // interrupted run leaves the cursor untouched and relies on state.jobs to skip
  // what already finished.
  const newestCreatedAt = newJobs.map((job) => job.CreatedAt?.getTime() ?? 0).reduce((latest, value) => Math.max(latest, value), 0);
  if (newestCreatedAt > 0) state.cursorCreatedAt = new Date(newestCreatedAt).toISOString();

  await saveState(state);
  console.log('Done.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
