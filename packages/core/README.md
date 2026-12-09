# agent-cassette-core

File format, request matching, and redaction for [Cassette](https://github.com/AnmolSahai/cassette). This package does not open a network connection.

```bash
npm install agent-cassette-core
```

```ts
import {
  assertMatch,
  createCassette,
  createMatchState,
  recordInteraction,
  writeCassette,
} from "agent-cassette-core";
```

Recordings are `.cassette.json` files. The schema is version 1 and rejects unknown fields. Node 20 or newer. MIT licensed.
