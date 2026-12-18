import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ListQueuesCommand,
  PurgeQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import { Hono } from "hono";
import { z } from "zod";
import { getSqsClient } from "./aws";
import { type AppEnv, defineHandler, requireService } from "./context";
import { messageModel, queueModel, sendMessageRequestModel } from "./schema/sqs";

const COUNT_ATTRIBUTES = [
  "ApproximateNumberOfMessages",
  "ApproximateNumberOfMessagesNotVisible",
  "ApproximateNumberOfMessagesDelayed",
] as const;

const count = (attributes: Record<string, string> | undefined, name: string): number | null => {
  const value = Number(attributes?.[name]);
  return Number.isFinite(value) ? value : null;
};

async function queueCounts(sqs: SQSClient, url: string) {
  try {
    const { Attributes } = await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: [...COUNT_ATTRIBUTES] }),
    );
    return {
      Available: count(Attributes, "ApproximateNumberOfMessages"),
      InFlight: count(Attributes, "ApproximateNumberOfMessagesNotVisible"),
      Delayed: count(Attributes, "ApproximateNumberOfMessagesDelayed"),
    };
  } catch {
    return { Available: null, InFlight: null, Delayed: null };
  }
}

export const sqsRoutes = new Hono<AppEnv>();

sqsRoutes.use("*", requireService("sqs", getSqsClient));

async function queueUrl(sqs: SQSClient, name: string): Promise<string> {
  const response = await sqs.send(new GetQueueUrlCommand({ QueueName: name }));
  return response.QueueUrl ?? "";
}

sqsRoutes.get(
  "/queues",
  defineHandler({ response: z.array(queueModel) })(async (c) => {
    const sqs = c.get("sqs");
    const response = await sqs.send(new ListQueuesCommand({}));
    return Promise.all(
      (response.QueueUrls ?? []).map(async (url) => ({
        Url: url,
        Name: url.split("/").pop() ?? url,
        ...(await queueCounts(sqs, url)),
      })),
    );
  }),
);

const queueParam = z.object({ queueName: z.string() });

sqsRoutes.get(
  "/queues/:queueName/messages",
  defineHandler({ param: queueParam, response: z.array(messageModel) })(async (c, { param: { queueName } }) => {
    const sqs = c.get("sqs");
    const response = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: await queueUrl(sqs, queueName),
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 0, // Short polling
        VisibilityTimeout: 0, // Make messages visible again immediately (peek mode)
        MessageSystemAttributeNames: ["All"],
        MessageAttributeNames: ["All"],
      }),
    );

    return response.Messages ?? [];
  }),
);

sqsRoutes.post(
  "/queues/:queueName/messages",
  defineHandler({ param: queueParam, json: sendMessageRequestModel })(
    async (c, { param: { queueName }, json: body }) => {
      const sqs = c.get("sqs");
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: await queueUrl(sqs, queueName),
          MessageBody: body.Body,
          DelaySeconds: body.DelaySeconds ?? 0,
        }),
      );
      return { message: "Message sent successfully" };
    },
  ),
);

sqsRoutes.delete("/queues/:queueName/messages/:receiptHandle{.+}", async (c) => {
  const sqs = c.get("sqs");
  await sqs.send(
    new DeleteMessageCommand({
      QueueUrl: await queueUrl(sqs, c.req.param("queueName")),
      ReceiptHandle: c.req.param("receiptHandle"),
    }),
  );
  return c.json({ message: "Message deleted successfully" });
});

sqsRoutes.post("/queues/:queueName/purge", async (c) => {
  const sqs = c.get("sqs");
  await sqs.send(new PurgeQueueCommand({ QueueUrl: await queueUrl(sqs, c.req.param("queueName")) }));
  return c.json({ message: "Queue purged successfully" });
});
