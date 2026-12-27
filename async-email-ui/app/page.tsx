"use client";

import { type FormEvent, useRef, useState } from "react";

const API_URL = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:3000").replace(/\/+$/, "");

export default function Home() {
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  const sendEmail = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setStatus("Queueing email...");
    try {
      const res = await fetch(`${API_URL}/send-email`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email }),
        // Bound the wait for both headers and the response body. A timeout does
        // not prove the job was never queued, so do not retry automatically.
        signal: AbortSignal.timeout(15_000),
      });

      const data = await res.json();

      if (res.ok && data.success === true) {
        setStatus("✅ Email queued successfully (delivery not confirmed)");
      } else if (res.status === 400) {
        setStatus("❌ Enter a valid email address");
      } else {
        setStatus("❌ Queueing not confirmed. Check before retrying.");
      }
    } catch {
      setStatus("❌ Queueing not confirmed. Check before retrying.");
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return (
    <main className="min-h-screen flex items-center justify-center bg-zinc-950 text-white">
      <div className="w-full max-w-md p-8 rounded-3xl border border-zinc-800 bg-zinc-900">
        <h1 className="text-3xl font-bold mb-4">
          Async Email Processor
        </h1>

        <p className="text-zinc-400 mb-6">
          Send emails through Redis + BullMQ
        </p>

        <form onSubmit={sendEmail} aria-busy={pending}>
          <label htmlFor="recipient" className="block mb-2">Recipient email</label>
          <input
            id="recipient"
            type="email"
            required
            disabled={pending}
            placeholder="Enter email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full p-3 rounded-xl bg-zinc-800 border border-zinc-700 mb-4"
          />

          <button
            type="submit"
            disabled={pending}
            className="w-full p-3 rounded-xl bg-white text-black font-semibold disabled:opacity-60"
          >
            {pending ? "Queueing..." : "Send Email"}
          </button>
        </form>

        <p role="status" className="mt-4 text-center">
          {status}
        </p>
      </div>
    </main>
  );
}
