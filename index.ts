import { exec } from "child_process";
import { format, subDays } from "date-fns";
import { CronJob } from "cron";
import fs from "fs";
import path from "path";
import { Upload } from "@aws-sdk/lib-storage";
import {
  S3Client,
  ListObjectsV2Command,
  ListObjectsV2CommandInput,
  DeleteObjectsCommandInput,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";

const DUMPS_PATH = process.env.DUMPS_PATH || "/dumps";
const DATETIME_FORMAT = "yyyy-MM-dd_HH-mm-ss";
const DAILY_FORMAT = "yyyy-MM-dd";
const HOURLY_FORMAT = "yyyy-MM-dd_HH";

// if needed, we should create the dumps folder
if (!fs.existsSync(DUMPS_PATH)) {
  console.log(`Dumps folder has been created (${DUMPS_PATH})`);
  fs.mkdirSync(DUMPS_PATH, { recursive: true });
}

// prepare remote s3 (backup destination)
const s3 =
  process.env.S3_API_KEY &&
  process.env.S3_API_SECRET &&
  process.env.S3_API_ENDPOINT &&
  process.env.S3_BUCKET_NAME
    ? new S3Client({
        credentials: {
          accessKeyId: process.env.S3_API_KEY,
          secretAccessKey: process.env.S3_API_SECRET,
        },
        region: process.env.S3_REGION,
        endpoint: process.env.S3_API_ENDPOINT,
        forcePathStyle: true,
      })
    : undefined;

console.log(
  `S3 client ${s3 ? "configured" : "NOT configured"} (endpoint=${process.env.S3_API_ENDPOINT}, bucket=${process.env.S3_BUCKET_NAME}, key=${!!process.env.S3_API_KEY})`,
);

// start cron job (run every 15 minutes)
new CronJob(
  "*/15 * * * *",
  dump,
  () => {
    console.log(`Dump job has been completed`);
  },
  false,
  "Europe/Paris",
).start();

// run a sh command as a Promise, it returns a promise with the output
function sh(command: string, cwd: string) {
  return new Promise((resolve, reject) => {
    exec(command, { cwd }, (error, stdout, stderr) => {
      if (error) {
        console.log(`error: ${error.message}`);
        return reject(stderr || error.message);
      }
      resolve(stdout);
    });
  });
}

type SiloContainer = {
  id: string;
  prefix: string;
  accessKey: string;
  secretKey: string;
  buckets: string[];
  frequency: "daily" | "hourly" | "weekly";
  daysRetention: number;
};

// escape a string for safe inclusion in a shell command (single-quote style)
function shellEscape(str: string): string {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

// build the MC_HOST_local env var value for mcli inside the container
function buildMcHost(accessKey: string, secretKey: string): string {
  const encodedAccess = encodeURIComponent(accessKey);
  const encodedSecret = encodeURIComponent(secretKey);
  return `http://${encodedAccess}:${encodedSecret}@localhost:9000`;
}

// run the dump routine
async function dump() {
  console.log(`Starting dump routine`);

  const routineDatetime = new Date().toISOString();
  const routinePath = path.join(DUMPS_PATH, routineDatetime);

  // clean dumps folder (keep only the most recent one)
  try {
    await clearDumpsFolder();
  } catch {
    console.error(`Unable to clean dumps folder`);
  }

  // get all containers ids with fr.aleygues.silodump label
  let containersIds: string[] = [];
  {
    const output = (await sh(
      "docker ps -q -f 'label=fr.aleygues.silodump'",
      ".",
    )) as string;
    containersIds = output
      .split("\n")
      .map((e) => e.trim())
      .filter((e) => !!e);
  }

  console.log(
    `${containersIds.length} container(s) to dump found: ${containersIds.join(", ")}`,
  );
  if (!containersIds.length) {
    return;
  }

  // inspect these containers to get labels information
  let containersData: SiloContainer[] = [];
  try {
    const output = (await sh(
      `docker inspect ${containersIds.join(" ")}`,
      ".",
    )) as string;
    const json = JSON.parse(output);

    const passedPrefixes: string[] = [];
    for (const container of json) {
      const labels = container.Config.Labels;

      if ("fr.aleygues.silodump" in labels === false) {
        console.warn(`Container ${container.Id} does not has silodump label`);
        continue;
      }

      if (
        typeof labels["fr.aleygues.silodump.prefix"] !== "string" ||
        !labels["fr.aleygues.silodump.prefix"]
      ) {
        console.error(`Container ${container.Id} must have silodump.prefix label`);
        continue;
      }

      const prefix = labels["fr.aleygues.silodump.prefix"];
      if (passedPrefixes.includes(prefix)) {
        console.error(`Container ${container.Id} uses a prefix already used`);
        continue;
      }
      passedPrefixes.push(prefix);

      if (
        typeof labels["fr.aleygues.silodump.frequency"] === "string" &&
        ["daily", "hourly", "weekly"].includes(
          labels["fr.aleygues.silodump.frequency"],
        ) === false
      ) {
        console.error(
          `Container ${container.Id} uses a frequency that does not exist (${labels["fr.aleygues.silodump.frequency"]})`,
        );
        continue;
      }

      if (
        typeof labels["fr.aleygues.silodump.daysRetention"] === "string" &&
        /^[0-9]+$/.test(labels["fr.aleygues.silodump.daysRetention"]) === false
      ) {
        console.error(
          `Container ${container.Id} uses an invalid silodump.daysRetention value`,
        );
        continue;
      }

      // credentials come from labels if present, otherwise from the silo
      // container env (MINIO_ROOT_USER/MINIO_ROOT_PASSWORD, then
      // MINIO_ACCESS_KEY/MINIO_SECRET_KEY)
      const env: Record<string, string> = {};
      for (const entry of container.Config.Env ?? []) {
        const idx = entry.indexOf("=");
        if (idx > 0) {
          env[entry.slice(0, idx)] = entry.slice(idx + 1);
        }
      }
      const accessKey =
        typeof labels["fr.aleygues.silodump.accessKey"] === "string" &&
        labels["fr.aleygues.silodump.accessKey"]
          ? labels["fr.aleygues.silodump.accessKey"]
          : env["MINIO_ROOT_USER"] || env["MINIO_ACCESS_KEY"];
      const secretKey =
        typeof labels["fr.aleygues.silodump.secretKey"] === "string" &&
        labels["fr.aleygues.silodump.secretKey"]
          ? labels["fr.aleygues.silodump.secretKey"]
          : env["MINIO_ROOT_PASSWORD"] || env["MINIO_SECRET_KEY"];

      if (!accessKey || !secretKey) {
        console.error(
          `Container ${container.Id} must have silodump.accessKey/silodump.secretKey labels or MINIO_ROOT_USER/MINIO_ROOT_PASSWORD env vars`,
        );
        continue;
      }

      containersData.push({
        id: container.Id,
        prefix,
        accessKey,
        secretKey,
        buckets: labels["fr.aleygues.silodump.buckets"]
          ? String(labels["fr.aleygues.silodump.buckets"])
              .split(",")
              .map((b: string) => b.trim())
              .filter((b: string) => !!b)
          : [],
        frequency: labels["fr.aleygues.silodump.frequency"] || "daily",
        daysRetention: labels["fr.aleygues.silodump.daysRetention"]
          ? Number(labels["fr.aleygues.silodump.daysRetention"])
          : 7,
      });
    }

    console.log(
      `Parsed ${containersData.length} container(s) with valid silodump labels:`,
    );
    for (const c of containersData) {
      console.log(
        `  - ${c.id.slice(0, 12)} prefix=${c.prefix} buckets=${c.buckets.length ? c.buckets.join(",") : "all"} freq=${c.frequency} retention=${c.daysRetention}d auth=${!!c.accessKey}`,
      );
    }
  } catch (e) {
    console.error(`Unable to inspect containers`, e);
    return;
  }

  // list remote objects
  let remoteDumps: string[] = [];
  try {
    remoteDumps = await getRemoteDumps();
    console.log(`Found ${remoteDumps.length} remote object(s) in bucket`);
  } catch (e) {
    console.error(`Unable to list all s3 objects`, e);
    return;
  }

  for (const container of containersData) {
    // we should check if we need to generate the dump
    const searchKey = `silodump_${container.prefix}_${format(
      new Date(),
      container.frequency === "daily" ? DAILY_FORMAT : HOURLY_FORMAT,
    )}`;

    console.log(
      `Checking container ${container.id.slice(0, 12)} (prefix=${container.prefix}), searchKey=${searchKey}`,
    );

    if (remoteDumps.find((dump) => dump.startsWith(searchKey))) {
      console.log(`A dump already exists for ${searchKey}, skipping`);
      continue;
    }

    try {
      if (!fs.existsSync(routinePath)) {
        fs.mkdirSync(routinePath, { recursive: true });
      }

      const routinePrefix = `silodump_${container.prefix}_${format(
        new Date(),
        DATETIME_FORMAT,
      )}/`;

      console.log(
        `Generating dump for container ${container.id.slice(0, 12)} -> s3://${process.env.S3_BUCKET_NAME}/${routinePrefix}`,
      );

      // cleanup any orphaned temp dirs from previous crashed runs
      await cleanupOrphanedTempDirs(container.id);

      const pushed = await pushSiloDump(container, routinePath, routinePrefix);
      console.log(
        `Dump of container ${container.id.slice(0, 12)} has been pushed (${pushed} archive(s)), cleaning`,
      );

      try {
        const deleted = await clearDumps(
          container.prefix,
          container.daysRetention,
          remoteDumps,
        );
        console.log(
          `Dumps starting with silodump_${container.prefix} and older than ${container.daysRetention} days has been deleted (${deleted} object(s))`,
        );
      } catch (e) {
        console.error(
          `Unable to clean old dumps for prefix ${container.prefix} and days retention of ${container.daysRetention}`,
          e,
        );
      }
    } catch (e) {
      console.debug(`Error is: `, e);
      console.error(`Error dumping container ${container.id}`);
      continue;
    }
  }
}

// list all buckets of the source silo using mcli inside the container,
// filtered by the silodump.buckets label if any
async function listSiloBuckets(container: SiloContainer): Promise<string[]> {
  const mcHost = buildMcHost(container.accessKey, container.secretKey);
  const output = (await sh(
    `docker exec -e MC_HOST_local=${shellEscape(mcHost)} ${container.id} mcli ls local/`,
    ".",
  )) as string;

  // parse mcli ls output: lines like "[2024-01-15 10:30:00 UTC]     0B bucketname/"
  const allBuckets: string[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const lastPart = parts[parts.length - 1];
    const bucketName = lastPart.replace(/\/+$/, "");
    if (bucketName) {
      allBuckets.push(bucketName);
    }
  }

  if (!container.buckets.length) {
    return allBuckets;
  }
  return allBuckets.filter((b) => container.buckets.includes(b));
}

// dump all buckets of a silo container using docker exec + mcli mirror + tar,
// and push one tar.gz archive per bucket to the remote bucket under routinePrefix
async function pushSiloDump(
  container: SiloContainer,
  routinePath: string,
  routinePrefix: string,
): Promise<number> {
  const buckets = await listSiloBuckets(container);
  console.log(
    `Silo ${container.id.slice(0, 12)}: ${buckets.length} bucket(s) to backup: ${buckets.join(", ")}`,
  );

  let pushed = 0;
  let failed = 0;
  for (const bucket of buckets) {
    const dumpPath = path.join(routinePath, `${bucket}.tar.gz`);
    const remoteKey = `${routinePrefix}${bucket}.tar.gz`;

    try {
      console.log(`Dumping bucket ${bucket} from container ${container.id.slice(0, 12)}...`);
      await dumpBucket(container, bucket, dumpPath);
      await pushDump(dumpPath, remoteKey);
      pushed++;
    } catch (e) {
      failed++;
      console.error(`Unable to dump bucket ${bucket}`, e);
    } finally {
      try {
        fs.rmSync(dumpPath, { force: true });
      } catch (e) {
        console.error(`Unable to delete local dump ${dumpPath}`, e);
      }
    }
  }

  if (failed) {
    console.warn(
      `Dump of container ${container.id.slice(0, 12)}: ${failed} bucket archive(s) could not be pushed`,
    );
  }

  return pushed;
}

// clean up orphaned /tmp/silodump-* directories inside a silo container
// (left behind by previous crashed/interrupted runs)
async function cleanupOrphanedTempDirs(containerId: string): Promise<void> {
  try {
    await sh(
      `docker exec ${containerId} sh -c 'rm -rf /tmp/silodump-* 2>/dev/null; true'`,
      ".",
    );
  } catch (e) {
    console.error(
      `Unable to cleanup orphaned temp dirs in container ${containerId.slice(0, 12)}`,
      e,
    );
  }
}

// dump a single bucket using docker exec + mcli mirror inside the silo container,
// then docker cp to bring files into the dump container, then create the tar.gz locally
async function dumpBucket(
  container: SiloContainer,
  bucket: string,
  localPath: string,
): Promise<void> {
  const tempDir = `/tmp/silodump-${Date.now()}`;
  const localTempDir = path.join(DUMPS_PATH, `tmp-${Date.now()}`);
  const mcHost = buildMcHost(container.accessKey, container.secretKey);

  try {
    // 1. mirror bucket to a temp dir inside the silo container
    await sh(
      `docker exec -e MC_HOST_local=${shellEscape(mcHost)} ${container.id} mcli mirror local/${bucket} ${tempDir}`,
      ".",
    );

    // 2. copy files from the silo container into the dump container
    fs.mkdirSync(localTempDir, { recursive: true });
    await sh(
      `docker cp ${container.id}:${tempDir}/. ${localTempDir}/`,
      ".",
    );

    // 3. create the tar.gz locally (tar is available in the dump container)
    await sh(
      `tar czf "${localPath}" -C "${localTempDir}" .`,
      ".",
    );
  } finally {
    // cleanup temp dir inside the silo container
    try {
      await sh(`docker exec ${container.id} rm -rf ${tempDir}`, ".");
    } catch (e) {
      console.error(
        `Unable to cleanup temp dir ${tempDir} in container ${container.id.slice(0, 12)}`,
        e,
      );
    }
    // cleanup local temp dir
    try {
      fs.rmSync(localTempDir, { recursive: true, force: true });
    } catch (e) {
      console.error(`Unable to cleanup local temp dir ${localTempDir}`, e);
    }
  }
}

// upload a local file to the remote S3 bucket
async function pushDump(localPath: string, remoteKey: string): Promise<void> {
  if (!s3) {
    throw new Error(`Remote S3 client is not configured`);
  }

  const fileStream = fs.createReadStream(localPath);
  const upload = new Upload({
    client: s3,
    params: {
      Bucket: process.env.S3_BUCKET_NAME,
      Key: remoteKey,
      Body: fileStream,
    },
  });
  await upload.done();

  console.log(`Archive s3://${process.env.S3_BUCKET_NAME}/${remoteKey} pushed`);
}

// list all remote object keys (paginated)
async function getRemoteDumps(): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined = undefined;
  do {
    const params: ListObjectsV2CommandInput = {
      Bucket: process.env.S3_BUCKET_NAME,
      ContinuationToken: continuationToken,
    };
    const result = await s3?.send(new ListObjectsV2Command(params));

    if (
      !result ||
      (result.$metadata.httpStatusCode && result.$metadata.httpStatusCode > 299)
    ) {
      throw new Error();
    }

    for (const content of result.Contents ?? []) {
      if (content.Key) {
        keys.push(content.Key);
      }
    }

    continuationToken = result.IsTruncated
      ? result.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return keys;
}

// delete remote dump objects older than daysRetention
async function clearDumps(
  prefix: string,
  daysRetention: number,
  remoteDumps: string[],
): Promise<number> {
  const fullPrefixWithUnderscore = `silodump_${prefix}_`;
  const dumps = remoteDumps.filter((dump) =>
    dump.startsWith(fullPrefixWithUnderscore),
  );

  const minDatetime = `${fullPrefixWithUnderscore}${format(
    subDays(new Date(), daysRetention),
    DATETIME_FORMAT,
  )}`;

  const dumpsToDelete = dumps.filter((dump) => dump < minDatetime);
  console.log(
    `${dumpsToDelete.length} remote object(s) older than ${daysRetention} days to delete`,
  );

  // DeleteObjects accepts at most 1000 objects per call
  for (let i = 0; i < dumpsToDelete.length; i += 1000) {
    const chunk = dumpsToDelete.slice(i, i + 1000);
    const bucketParams: DeleteObjectsCommandInput = {
      Bucket: process.env.S3_BUCKET_NAME,
      Delete: {
        Objects: chunk.map((dump) => ({
          Key: dump,
        })),
      },
    };

    const result = await s3?.send(new DeleteObjectsCommand(bucketParams));

    if (
      !result ||
      (result.$metadata.httpStatusCode && result.$metadata.httpStatusCode > 299)
    ) {
      throw new Error();
    }
  }

  return dumpsToDelete.length;
}

// clean old local dump folders, keep only the most recent one
async function clearDumpsFolder() {
  if (!fs.existsSync(DUMPS_PATH)) {
    return;
  }

  const entries = fs.readdirSync(DUMPS_PATH, { withFileTypes: true });
  const folders = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  // Keep the most recent existing folder (very previous run) and delete older ones
  const foldersToDelete = folders.slice(0, -1);

  for (const folder of foldersToDelete) {
    try {
      fs.rmSync(path.join(DUMPS_PATH, folder), {
        recursive: true,
        force: true,
      });
    } catch (e) {
      console.error(`Unable to delete ${folder} in dumps folder`);
    }
  }
}
