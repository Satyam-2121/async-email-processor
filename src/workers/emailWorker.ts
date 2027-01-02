import { UnrecoverableError, Worker } from "bullmq";
import nodemailer from "nodemailer";
import { redisConnection } from "../redisConnection";
import { parseRecipient } from "../recipient";

const emailUser = process.env.EMAIL_USER?.trim();
const emailPassword = process.env.EMAIL_PASS;

if (!emailUser || !emailPassword?.trim()) {
  throw new Error("Set EMAIL_USER and EMAIL_PASS before starting the email worker.");
}

const transporter = nodemailer.createTransport({
  service: "gmail",
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 60_000,
  auth: {
    user: emailUser,
    pass: emailPassword,
  },
});

const worker = new Worker(
  "emailQueue",
  async (job) => {
    const email = parseRecipient(job.data?.email);
    if (email === null) {
      throw new UnrecoverableError("Invalid email job recipient");
    }
    console.log("Processing job:", job.id);

    try {
      await transporter.sendMail({
        from: emailUser,
        to: email,
        subject: "Test Email from BullMQ",
        text: "Hello! This email was sent asynchronously using Redis + BullMQ.",
      });
    } catch (error) {
      if (
        error instanceof Error &&
        "responseCode" in error &&
        typeof error.responseCode === "number" &&
        error.responseCode >= 500 &&
        error.responseCode < 600
      ) {
        throw new UnrecoverableError(error.message);
      }
      throw error;
    }

    console.log(`Email job ${job.id} accepted by SMTP (inbox delivery unconfirmed)`);
  },
  { connection: redisConnection }
);

worker.on("completed", (job) => {
  console.log(`Job ${job?.id} completed`);
});

worker.on("failed", (job, err) => {
  console.log(`Job ${job?.id} failed`);
  console.log(err.message);
});

// Connection errors are separate from individual delivery failures.
worker.on("error", (error) => {
  console.error("Email worker error:", error.message);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  try {
    await worker.close();
  } catch (error) {
    console.error("Could not close email worker:", error);
    process.exitCode = 1;
  } finally {
    try {
      transporter.close();
    } catch (error) {
      console.error("Could not close email transport:", error);
      process.exitCode = 1;
    }
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
