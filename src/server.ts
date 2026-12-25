import cors from "cors";
import express, { type ErrorRequestHandler } from "express";
import { emailQueue, enqueueEmail, isEmailQueueReady } from "./queues/emailQueue";

const app = express();

app.use(cors());

app.get("/", (req, res) => {
  res.send("Server is running!");
});

app.get("/ready", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const ready = await isEmailQueueReady();
    return res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "unavailable" });
  } catch (error) {
    console.error("Email queue readiness check failed:", error);
    return res.status(503).json({ status: "unavailable" });
  }
});

app.use(express.json());


app.post("/send-email", async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";

  // Accept one plain mailbox, not Nodemailer's display-name/group/list syntax.
  // In particular, a comma-separated recipient with only one @ must not pass.
  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    /[\x00-\x1f\x7f<>,;:"\\()[\]]/.test(email)
  ) {
    return res.status(400).json({
      success: false,
      message: "A valid email address is required",
    });
  }

  try {
    const job = await enqueueEmail(email);
    return res.json({
      success: true,
      message: "Job added to queue",
      jobId: job.id,
    });
  } catch (error) {
    console.error("Failed to queue email:", error);
    return res.status(503).json({
      success: false,
      message: "Email service is temporarily unavailable",
    });
  }
});

const handleJsonErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (error.type === "entity.parse.failed") {
    res.status(400).json({ success: false, message: "Invalid JSON request body" });
  } else if (error.type === "entity.too.large") {
    res.status(413).json({ success: false, message: "Request body is too large" });
  } else if (error.type === "charset.unsupported" || error.type === "encoding.unsupported") {
    res.status(415).json({ success: false, message: "Unsupported JSON charset or content encoding" });
  } else {
    next(error);
  }
};

app.use(handleJsonErrors);

const port = Number(process.env.PORT ?? 3000);

const server = app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.close(async (error) => {
    if (error) {
      console.error("Could not close email API server:", error);
      process.exitCode = 1;
    }
    try {
      await emailQueue.close();
    } catch (error) {
      console.error("Could not close email queue:", error);
      process.exitCode = 1;
    }
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
