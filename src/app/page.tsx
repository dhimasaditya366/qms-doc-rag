import { Chat } from "./chat";

export default function Home() {
  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">Ask your QMS documents</h1>
        <p className="text-sm leading-6 text-stone-600">
          Questions are answered only from nine fictional ISO 9001-style documents (quality manual, SOPs, a work
          instruction) of a made-up machining company. Every claim cites the chunk it came from; if retrieval is weak,
          the app says so instead of guessing.
        </p>
      </section>
      <Chat />
    </div>
  );
}
