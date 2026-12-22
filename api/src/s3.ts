import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandInput,
  paginateListObjectsV2,
  type S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { getS3Client } from "./aws";
import { type AppEnv, defineHandler, requireService } from "./context";
import {
  bucketModel,
  copyPrefixRequestModel,
  copyRequestModel,
  deletePrefixRequestModel,
  downloadPrefixQueryModel,
  downloadQueryModel,
  type ObjectListInput,
  type ObjectListQuery,
  objectListModel,
  objectListQueryModel,
  s3ObjectContentModel,
  type s3ObjectModel,
  uploadFormModel,
} from "./schema/s3";
import { safeZipPath, type ZipEntry, zipStream } from "./zip";

const COPY_CONCURRENCY = 10;
const bucketParam = z.object({ bucket: z.string() });
const objectParam = z.object({ bucket: z.string(), key: z.string() });

export const s3Routes = new Hono<AppEnv>();

s3Routes.use("*", requireService("s3", getS3Client));

async function* allObjectPages(s3: S3Client, bucket: string, prefix: string): AsyncGenerator<string[]> {
  for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket: bucket, Prefix: prefix })) {
    yield (page.Contents ?? []).flatMap((obj) => (obj.Key === undefined ? [] : [obj.Key]));
  }
}

async function* allObjectKeys(s3: S3Client, bucket: string, prefix: string): AsyncGenerator<string> {
  for await (const page of allObjectPages(s3, bucket, prefix)) yield* page;
}

async function fetchObjects(
  s3: S3Client,
  bucket: string,
  { prefix, continuation_token, max_keys, filter_text, delimiter }: ObjectListQuery,
): Promise<ObjectListInput> {
  const input: ListObjectsV2CommandInput = {
    Bucket: bucket,
    Prefix: filter_text ? prefix + filter_text : prefix,
    Delimiter: delimiter,
    MaxKeys: max_keys,
  };
  if (continuation_token) input.ContinuationToken = continuation_token;

  const response = await s3.send(new ListObjectsV2Command(input));

  const objects: z.input<typeof s3ObjectModel>[] = [];
  for (const obj of response.Contents ?? []) {
    // Skip the folder itself if it appears in contents
    if (obj.Key === prefix && prefix !== "") continue;
    objects.push(obj);
  }

  return {
    Objects: objects,
    CommonPrefixes: response.CommonPrefixes,
    Prefix: prefix,
    NextContinuationToken: response.NextContinuationToken,
    IsTruncated: response.IsTruncated,
  };
}

/** RFC 5987: survives quotes, backslashes and non-ASCII in keys. */
function contentDisposition(disposition: string, filename: string): string {
  // Browsers prefer `filename*`; `filename` is the ASCII fallback.
  const ascii = filename.replace(/[^\x20-\x7e]/g, "?").replace(/["\\]/g, "'");
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function forEachWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) await fn(items[cursor++] as T);
  });
  await Promise.all(workers);
}

s3Routes.get(
  "/buckets",
  defineHandler({ response: z.array(bucketModel) })(async (c) => {
    const response = await c.get("s3").send(new ListBucketsCommand({}));
    return response.Buckets ?? [];
  }),
);

s3Routes.get(
  "/buckets/:bucket/objects",
  defineHandler({ param: bucketParam, query: objectListQueryModel, response: objectListModel })(
    (c, { param: { bucket }, query }) => fetchObjects(c.get("s3"), bucket, query),
  ),
);

s3Routes.get(
  "/buckets/:bucket/objects/:key{.+}",
  defineHandler({ param: objectParam, response: s3ObjectContentModel })(async (c, { param: { bucket, key } }) => {
    const s3 = c.get("s3");

    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));

    let content: string | null = null;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(await obj.Body?.transformToByteArray());
    } catch (e) {
      if (!(e instanceof TypeError)) throw e;
    }

    return {
      Key: key,
      LastModified: obj.LastModified,
      ETag: obj.ETag,
      Size: obj.ContentLength,
      StorageClass: obj.StorageClass,
      ContentType: obj.ContentType,
      Metadata: obj.Metadata,
      Content: content,
    };
  }),
);

s3Routes.get(
  "/buckets/:bucket/download/:key{.+}",
  defineHandler({ param: objectParam, query: downloadQueryModel })(
    async (c, { param: { bucket, key }, query: { inline } }) => {
      const response = await c.get("s3").send(new GetObjectCommand({ Bucket: bucket, Key: key }));

      let contentType = response.ContentType || "application/octet-stream";
      // If generic or missing, try to guess from filename
      if (contentType === "application/octet-stream") contentType = Bun.file(key).type;
      // Without a charset, `?inline=true` previews of UTF-8 text render as mojibake.
      if (contentType.startsWith("text/") && !contentType.includes("charset=")) contentType += "; charset=utf-8";

      const disposition = inline ? "inline" : "attachment";
      return new Response(response.Body?.transformToWebStream(), {
        headers: {
          "Content-Type": contentType,
          "Content-Disposition": contentDisposition(disposition, key.split("/").pop() ?? key),
          "X-Content-Type-Options": "nosniff",
          // Sandbox inline downloads (HTML/SVG) so user content cannot run scripts on this origin;
          // skip PDFs because Chromium's built-in viewer refuses sandboxed responses.
          ...(inline && !contentType.toLowerCase().startsWith("application/pdf")
            ? { "Content-Security-Policy": "sandbox" }
            : {}),
          ...(response.ContentLength !== undefined ? { "Content-Length": String(response.ContentLength) } : {}),
        },
      });
    },
  ),
);

s3Routes.put("/buckets/:bucket/objects/:key{.+}", async (c) => {
  // Parse `c.req.raw.formData()` directly instead of `defineHandler({ form })`: Hono v5's
  // `bodyCache` retains the raw `arrayBuffer` alongside `formData`, doubling upload memory.
  const formData = await c.req.raw.formData().catch((e: unknown) => {
    throw new HTTPException(400, { message: `Malformed FormData request. ${String(e)}` });
  });
  const parsed = uploadFormModel.safeParse({ file: formData.get("file") });
  if (!parsed.success) throw new HTTPException(400, { message: z.prettifyError(parsed.error) });

  const bucket = c.req.param("bucket");
  const key = c.req.param("key");
  const { file } = parsed.data;
  const contentType = file.type || Bun.file(key).type;
  await new Upload({
    client: c.get("s3"),
    params: { Bucket: bucket, Key: key, Body: file, ContentType: contentType },
  }).done();

  return c.json({ message: "File uploaded successfully" });
});

s3Routes.delete("/buckets/:bucket/objects/:key{.+}", async (c) => {
  await c.get("s3").send(new DeleteObjectCommand({ Bucket: c.req.param("bucket"), Key: c.req.param("key") }));
  return c.json({ message: "Object deleted successfully" });
});

s3Routes.post(
  "/buckets/:bucket/delete-prefix",
  defineHandler({ param: bucketParam, json: deletePrefixRequestModel })(
    async (c, { param: { bucket }, json: { prefix } }) => {
      const s3 = c.get("s3");

      let count = 0;
      for await (const keys of allObjectPages(s3, bucket, prefix)) {
        if (keys.length === 0) continue;
        await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.map((Key) => ({ Key })) } }));
        count += keys.length;
      }

      return { message: `Deleted ${count} objects` };
    },
  ),
);

/** `CopySource` is a raw path that must be percent-encoded per segment. */
function copySource(bucket: string, key: string): string {
  return `${encodeURIComponent(bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;
}

s3Routes.post(
  "/copy",
  defineHandler({ json: copyRequestModel })(async (c, { json: req }) => {
    if (req.source_bucket === req.destination_bucket && req.source_key === req.destination_key) {
      throw new HTTPException(400, { message: "Source and destination must be different" });
    }
    const s3 = c.get("s3");

    await s3.send(
      new CopyObjectCommand({
        Bucket: req.destination_bucket,
        Key: req.destination_key,
        CopySource: copySource(req.source_bucket, req.source_key),
      }),
    );

    if (req.move) {
      await s3.send(new DeleteObjectCommand({ Bucket: req.source_bucket, Key: req.source_key }));
      return { message: "Object moved successfully" };
    }

    return { message: "Object copied successfully" };
  }),
);

s3Routes.post(
  "/copy-prefix",
  defineHandler({ json: copyPrefixRequestModel })(async (c, { json: req }) => {
    if (
      req.source_bucket === req.destination_bucket &&
      (req.destination_prefix === req.source_prefix || req.destination_prefix.startsWith(req.source_prefix))
    ) {
      throw new HTTPException(400, { message: "Destination prefix cannot be the same as or inside the source prefix" });
    }
    const s3 = c.get("s3");

    let count = 0;
    for await (const page of allObjectPages(s3, req.source_bucket, req.source_prefix)) {
      const keys = page.filter((key) => key.startsWith(req.source_prefix));
      await forEachWithConcurrency(keys, COPY_CONCURRENCY, (srcKey) =>
        s3.send(
          new CopyObjectCommand({
            Bucket: req.destination_bucket,
            Key: req.destination_prefix + srcKey.slice(req.source_prefix.length),
            CopySource: copySource(req.source_bucket, srcKey),
          }),
        ),
      );
      if (req.move && keys.length > 0) {
        await s3.send(
          new DeleteObjectsCommand({ Bucket: req.source_bucket, Delete: { Objects: keys.map((Key) => ({ Key })) } }),
        );
      }
      count += keys.length;
    }

    return { message: `Successfully ${req.move ? "moved" : "copied"} ${count} objects` };
  }),
);

s3Routes.get(
  "/buckets/:bucket/download-prefix",
  defineHandler({ param: bucketParam, query: downloadPrefixQueryModel })(
    (c, { param: { bucket }, query: { prefix } }) => {
      const s3 = c.get("s3");

      async function* entries(): AsyncGenerator<ZipEntry> {
        for await (const key of allObjectKeys(s3, bucket, prefix)) {
          if (key.endsWith("/")) continue;

          // Guard the lookup only: once bytes flow, a failure must surface.
          let body: ReadableStream<Uint8Array> | undefined;
          try {
            const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
            body = obj.Body?.transformToWebStream();
          } catch (e) {
            console.warn(`Error zipping ${key}: ${String(e)}`);
            continue;
          }
          if (!body) continue;

          const raw = key.startsWith(prefix) ? key.slice(prefix.length) : key;
          const arcname = safeZipPath(raw) || safeZipPath(key.split("/").pop() ?? "") || "file";

          yield { name: arcname, data: body };
        }
      }

      let filename = `${prefix.replace(/\/+$/, "").split("/").pop() ?? ""}.zip`;
      if (filename === ".zip") filename = "download.zip";

      return new Response(zipStream(entries()), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": contentDisposition("attachment", filename),
          "X-Content-Type-Options": "nosniff",
        },
      });
    },
  ),
);
