# Async Email Processor

An Express API queues email jobs in Redis through BullMQ. A separate worker sends
the emails through Gmail SMTP. A job ID acknowledges that the request was queued,
not that the email arrived. A completed worker job means the SMTP server accepted
the message, not that it reached the recipient’s inbox.

## Run locally

Requires Node.js 20 or newer, npm, and a local Redis server. From the repository root:

```sh
npm ci
cp .env.example .env
redis-server
```

In a second terminal, run the API with `npm run dev`. It defaults to port 3000
and reads `REDIS_HOST` and `REDIS_PORT` from the environment or `.env`.

```sh
curl -i http://localhost:3000/ready
```

To run the compiled API without the development watcher, use `npm run build`
then `npm start`. Rebuild after changing server code.

The readiness endpoint returns 200 when Redis is ready and 503 while it is
unavailable. It does not check SMTP delivery or whether a worker is running.

To send emails, set `EMAIL_USER` and `EMAIL_PASS` in `.env` using a Gmail address
and its app password. In a third terminal, from the repository root, start the
worker with `npm run worker`. After `npm run build`, use `npm run worker:start`
to run the compiled worker without ts-node. Keep credentials out of Git.
The API can enqueue jobs without the worker; only start the worker when you
intend to send queued email. BullMQ keeps at most 1,000 completed jobs as new
jobs complete. Failed jobs are not removed by this policy.
Each SMTP connection or greeting can take up to 10 seconds, and an idle
SMTP connection closes after 60 seconds.

```sh
curl -i -X POST http://localhost:3000/send-email \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com"}'
```

Use a single plain email address you control if testing delivery (not a recipient list or display name). The response includes a
`jobId` when Redis accepts the job. This API has no authentication, so keep
it private; do not expose it to the internet as-is.

## Checks

Run `npm test` and `npx tsc --noEmit` from the repository root. The queue
integration test uses a temporary Redis instance and is skipped if
`redis-server` is not installed. It does not send real email.
