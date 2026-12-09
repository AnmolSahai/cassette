# agent-cassette-vitest

Vitest adapter for [Cassette](https://github.com/AnmolSahai/cassette). `withCassette` records when the cassette file is missing and replays it otherwise.

```bash
npm install --save-dev agent-cassette-vitest vitest
```

```ts
import { expect, test } from "vitest";
import { withCassette } from "agent-cassette-vitest";
import { runAgent } from "./agent.js";

test("reads a file", async () => {
  const { answer } = await withCassette("read-notes", () => runAgent());
  expect(answer).toBe("notes.txt says hello");
});
```

With no options, the file is `cassettes/<name>.cassette.json` next to the test. Hybrid options are `match: "exact" | "tools"`, `ignoreArgs`, `unorderedReads`, and `readOnly`. They apply when the mode is hybrid. Strict replay ignores them. Peer dependency: `vitest` ^3. Node 20 or newer. MIT licensed.
