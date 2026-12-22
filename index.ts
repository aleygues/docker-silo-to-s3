import { exec } from "child_process";
import { PassThrough, Readable } from "stream";
import { format, subDays } from "date-fns";
import { CronJob } from "cron";
import archiver from "archiver";
import { Upload } from "@aws-sdk/lib-storage";
import {
  S3Client,
  ListObjectsV2Command,
  ListObjectsV2CommandInput,
  ListBucketsCommand,
  GetObjectCommand,
  DeleteObjectsCommandInput,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";

const DATETIME_FORMAT = "yyyy-MM-dd_HH-mm-ss";
const DAILY_FORMAT = "yyyy-MM-dd";
const HOURLY_FORMAT = "yyyy-MM-dd_HH";
const SOURCE_REGION = "us-east-1";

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
  endpoint: string;
  accessKey: string;
  secretKey: string;
  buckets: string[];
  prefix: string;
  frequency: "daily" | "hourly" | "weekly";
  daysRetention: number;
};

// run the dump routine
async function dump() {
  console.log(`Starting dump routine`);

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
        typeof labels["fr.aleygues.silodump.endpoint"] !== "string" ||
        !labels["fr.aleygues.silodump.endpoint"]
      ) {
        console.error(
          `Container ${container.Id} must have silodump.endpoint label`,
        );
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
        endpoint: labels["fr.aleygues.silodump.endpoint"],
        accessKey,
        secretKey,
        buckets: labels["fr.aleygues.silodump.buckets"]
          ? String(labels["fr.aleygues.silodump.buckets"])
              .split(",")
              .map((b: string) => b.trim())
              .filter((b: string) => !!b)
          : [],
        prefix,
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
        `  - ${c.id.slice(0, 12)} prefix=${c.prefix} endpoint=${c.endpoint} buckets=${c.buckets.length ? c.buckets.join(",") : "all"} freq=${c.frequency} retention=${c.daysRetention}d`,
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
      const sourceS3 = new S3Client({
        credentials: {
          accessKeyId: container.accessKey,
          secretAccessKey: container.secretKey,
        },
        region: SOURCE_REGION,
        endpoint: container.endpoint,
        forcePathStyle: true,
      });

      const routinePrefix = `silodump_${container.prefix}_${format(
        new Date(),
        DATETIME_FORMAT,
      )}/`;

      console.log(
        `Generating dump for container ${container.id.slice(0, 12)} -> s3://${process.env.S3_BUCKET_NAME}/${routinePrefix}`,
      );

      const pushed = await pushSiloDump(sourceS3, container, routinePrefix);
      console.log(
        `Dump of container ${container.id} has been pushed (${pushed} archive(s)), cleaning`,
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

// list all buckets of the source silo, filtered by the silodump.buckets label if any
async function listSiloBuckets(
  sourceS3: S3Client,
  container: SiloContainer,
): Promise<string[]> {
  const result = await sourceS3.send(new ListBucketsCommand({}));

  if (
    !result ||
    (result.$metadata.httpStatusCode && result.$metadata.httpStatusCode > 299)
  ) {
    throw new Error();
  }

  const buckets =
    result.Buckets?.map((bucket) => bucket.Name ?? "").filter((b) => !!b) ??
    [];

  if (!container.buckets.length) {
    return buckets;
  }
  return buckets.filter((b) => container.buckets.includes(b));
}

// list all object keys of a bucket (paginated)
async function listBucketObjects(
  sourceS3: S3Client,
  bucket: string,
): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined = undefined;
  do {
    const params: ListObjectsV2CommandInput = {
      Bucket: bucket,
      ContinuationToken: continuationToken,
    };
    const result = await sourceS3.send(new ListObjectsV2Command(params));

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

// zip all objects of each silo bucket and push one archive per bucket to the remote bucket under routinePrefix
async function pushSiloDump(
  sourceS3: S3Client,
  container: SiloContainer,
  routinePrefix: string,
): Promise<number> {
  const buckets = await listSiloBuckets(sourceS3, container);
  console.log(
    `Silo ${container.endpoint}: ${buckets.length} bucket(s) to backup: ${buckets.join(", ")}`,
  );

  let pushed = 0;
  let failed = 0;
  for (const bucket of buckets) {
    const keys = await listBucketObjects(sourceS3, bucket);
    console.log(`Bucket ${bucket}: ${keys.length} object(s) found`);

    try {
      await pushBucketZip(
        sourceS3,
        bucket,
        keys,
        `${routinePrefix}${bucket}.zip`,
      );
      pushed++;
    } catch (e) {
      failed++;
      console.error(`Unable to push zip archive for bucket ${bucket}`, e);
    }
  }

  if (failed) {
    console.warn(
      `Dump of container ${container.id.slice(0, 12)}: ${failed} bucket archive(s) could not be pushed`,
    );
  }

  return pushed;
}

// zip all objects of a bucket (object keys are kept as entry names inside the
// archive) and upload the archive to the remote bucket
async function pushBucketZip(
  sourceS3: S3Client,
  bucket: string,
  keys: string[],
  remoteKey: string,
): Promise<void> {
  if (!s3) {
    throw new Error(`Remote S3 client is not configured`);
  }

  const archive = archiver("zip", { zlib: { level: 9 } });
  const output = new PassThrough();
  archive.pipe(output);

  // archiver emits "entry" once an appended entry has been fully written:
  // wait for it before appending the next object so that at most one object
  // stream is held in memory at a time
  let entryResolve: (() => void) | null = null;
  let archiveError: Error | null = null;
  archive.on("entry", () => {
    entryResolve?.();
    entryResolve = null;
  });
  archive.on("error", (err: Error) => {
    archiveError = err;
    output.destroy(err);
    entryResolve?.();
    entryResolve = null;
  });

  let zipped = 0;
  let failed = 0;
  for (const key of keys) {
    try {
      const object = await sourceS3.send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
      );
      if (!object.Body) {
        throw new Error(`Empty body for ${bucket}/${key}`);
      }

      const entryDone = new Promise<void>((resolve) => {
        entryResolve = resolve;
      });
      archive.append(object.Body as Readable, { name: key });
      await entryDone;
      if (archiveError) {
        throw archiveError;
      }
      zipped++;
    } catch (e) {
      failed++;
      console.error(`Unable to add ${bucket}/${key} to the archive`, e);
    }
  }

  try {
    await archive.finalize();
  } catch {
    // the error is already reported through the "error" listener
  }
  if (archiveError) {
    throw archiveError;
  }

  const upload = new Upload({
    client: s3,
    params: {
      Bucket: process.env.S3_BUCKET_NAME,
      Key: remoteKey,
      Body: output,
    },
  });
  await upload.done();

  console.log(
    `Archive s3://${process.env.S3_BUCKET_NAME}/${remoteKey} pushed (${zipped} object(s) zipped, ${failed} skipped)`,
  );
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
