export type Provider = "anthropic" | "openai";

export interface Task {
  id: string;
  title: string;
  provider: Provider;
  model: "claude-haiku-4-5" | "gpt-4o-mini";
  prompt: string;
  /** Tool names the model may see. They are spread across the three MCP servers. */
  tools: readonly string[];
  minToolCalls: number;
  maxTurns: number;
  maxTokens: number;
}

const SYSTEM = `You are a support-ops agent for a small ticket queue. Obey the runbook. Paths are relative to the fixtures directory. When the runbook says "in one response", emit those tool calls together. Do not call a tool the runbook does not name. When the runbook is finished, reply with its FINAL line and no other text.`;

/**
 * Ten support-ops tasks. `triage-login` is the long run (a runbook of 12 tool
 * calls, two of them in one turn). The other nine are shorter and use a
 * different slice of the same three servers. Five call Claude Haiku, five
 * call gpt-4o-mini.
 */
export const tasks: readonly Task[] = [
  {
    id: "triage-login",
    title: "Triage the Northwind login ticket",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    minToolCalls: 8,
    maxTurns: 14,
    maxTokens: 400,
    tools: [
      "list_directory",
      "read_text_file",
      "write_file",
      "search_nodes",
      "create_entities",
      "add_observations",
      "get-sum",
      "echo",
    ],
    prompt: `${SYSTEM}

Runbook:
1. list_directory with path "queue".
2. In one response, read_text_file path "queue/ticket-1842.txt" and read_text_file path "playbooks/login.md".
3. read_text_file path "customers/northwind.txt".
4. search_nodes with query "Northwind".
5. create_entities with entities: [{"name":"Northwind","entityType":"account","observations":["plan team"]}].
6. add_observations with observations: [{"entityName":"Northwind","contents":["ticket 1842 password reset"]}].
7. read_text_file path "queue/ticket-1904.txt".
8. get-sum with a 2 and b 5.
9. write_file path "out/triage-1842.txt" and content "ticket: 1842\\naccount: Northwind\\npriority: 7\\n".
10. read_text_file path "out/triage-1842.txt".
11. echo with message "1842".
Reply exactly:
FINAL 1842 Northwind 7`,
  },
  {
    id: "triage-billing",
    title: "Triage the Brightleaf billing ticket",
    provider: "openai",
    model: "gpt-4o-mini",
    minToolCalls: 5,
    maxTurns: 10,
    maxTokens: 400,
    tools: ["read_text_file", "search_nodes", "create_entities", "add_observations", "get-sum", "write_file", "echo"],
    prompt: `${SYSTEM}

Runbook:
1. In one response, read_text_file path "queue/ticket-1901.txt" and read_text_file path "playbooks/billing.md".
2. search_nodes with query "Brightleaf".
3. create_entities with entities: [{"name":"Brightleaf","entityType":"account","observations":["plan starter"]}].
4. add_observations with observations: [{"entityName":"Brightleaf","contents":["ticket 1901 missing tax"]}].
5. get-sum with a 4 and b 1.
6. write_file path "out/triage-1901.txt" and content "ticket: 1901\\naccount: Brightleaf\\npriority: 5\\n".
7. echo with message "1901".
Reply exactly:
FINAL 1901 Brightleaf 5`,
  },
  {
    id: "queue-list",
    title: "Read the whole queue",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    minToolCalls: 4,
    maxTurns: 8,
    maxTokens: 400,
    tools: ["list_directory", "read_text_file", "echo", "search_nodes"],
    prompt: `${SYSTEM}

Runbook:
1. list_directory with path "queue".
2. In one response, read_text_file on "queue/ticket-1842.txt", "queue/ticket-1901.txt", and "queue/ticket-1904.txt".
3. search_nodes with query "queue".
4. echo with message "3".
Reply exactly:
FINAL 3`,
  },
  {
    id: "remember-northwind",
    title: "Remember the Northwind account",
    provider: "openai",
    model: "gpt-4o-mini",
    minToolCalls: 4,
    maxTurns: 8,
    maxTokens: 400,
    tools: ["read_text_file", "create_entities", "search_nodes", "read_graph", "echo"],
    prompt: `${SYSTEM}

Runbook:
1. read_text_file path "customers/northwind.txt".
2. create_entities with entities: [{"name":"Northwind","entityType":"account","observations":["plan team","owner Ada Iqbal"]}].
3. search_nodes with query "Northwind".
4. read_graph.
5. echo with message "Northwind".
Reply exactly:
FINAL Northwind team`,
  },
  {
    id: "playbook-read",
    title: "Open the login playbook",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    minToolCalls: 3,
    maxTurns: 8,
    maxTokens: 300,
    tools: ["list_directory", "read_text_file", "search_nodes", "echo"],
    prompt: `${SYSTEM}

Runbook:
1. list_directory with path "playbooks".
2. read_text_file path "playbooks/login.md".
3. search_nodes with query "login".
4. echo with message "Login".
Reply exactly:
FINAL Login`,
  },
  {
    id: "priority-sum",
    title: "Sum ticket 1842's priority numbers",
    provider: "openai",
    model: "gpt-4o-mini",
    minToolCalls: 3,
    maxTurns: 8,
    maxTokens: 300,
    tools: ["read_text_file", "get-sum", "write_file", "search_nodes"],
    prompt: `${SYSTEM}

Runbook:
1. read_text_file path "queue/ticket-1842.txt".
2. get-sum with a 2 and b 5.
3. write_file path "out/priority-1842.txt" and content "7\\n".
4. search_nodes with query "priority".
Reply exactly:
FINAL 7`,
  },
  {
    id: "handoff-note",
    title: "Write the outage handoff",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    minToolCalls: 3,
    maxTurns: 8,
    maxTokens: 400,
    tools: ["read_text_file", "write_file", "create_entities", "echo"],
    prompt: `${SYSTEM}

Runbook:
1. In one response, read_text_file path "queue/ticket-1904.txt" and read_text_file path "playbooks/outage.md".
2. write_file path "out/handoff-1904.txt" and content "ticket: 1904\\nnext: on-call\\n".
3. create_entities with entities: [{"name":"Northwind","entityType":"account","observations":["ticket 1904 login down"]}].
4. echo with message "1904".
Reply exactly:
FINAL 1904 on-call`,
  },
  {
    id: "relate-accounts",
    title: "Link Northwind and Brightleaf",
    provider: "openai",
    model: "gpt-4o-mini",
    minToolCalls: 4,
    maxTurns: 8,
    maxTokens: 500,
    tools: ["read_text_file", "create_entities", "create_relations", "read_graph", "echo"],
    prompt: `${SYSTEM}

Runbook:
1. In one response, read_text_file path "customers/northwind.txt" and read_text_file path "customers/brightleaf.txt".
2. create_entities with entities: [{"name":"Northwind","entityType":"account","observations":["plan team"]},{"name":"Brightleaf","entityType":"account","observations":["plan starter"]}].
3. create_relations with relations: [{"from":"Northwind","to":"Brightleaf","relationType":"queued with"}].
4. read_graph.
5. echo with message "linked".
Reply exactly:
FINAL Northwind Brightleaf`,
  },
  {
    id: "file-sizes",
    title: "Report two ticket file sizes",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    minToolCalls: 3,
    maxTurns: 8,
    maxTokens: 300,
    tools: ["get_file_info", "list_directory", "search_nodes", "echo"],
    prompt: `${SYSTEM}

Runbook:
1. In one response, get_file_info path "queue/ticket-1842.txt" and get_file_info path "queue/ticket-1901.txt".
2. list_directory with path "queue".
3. search_nodes with query "size".
4. echo with message "sizes".
Reply with exactly FINAL, then the size in bytes of ticket 1842, then the size in bytes of ticket 1901, separated by single spaces. Copy only the integer on each size line. Ignore created, modified, and accessed.`,
  },
  {
    id: "urgent-ticket",
    title: "Pick the most urgent ticket",
    provider: "openai",
    model: "gpt-4o-mini",
    minToolCalls: 4,
    maxTurns: 8,
    maxTokens: 400,
    tools: ["list_directory", "read_text_file", "create_entities", "echo"],
    prompt: `${SYSTEM}

Runbook:
1. list_directory with path "queue".
2. In one response, read_text_file on each .txt file that listing showed. Read only those queue files.
3. The most urgent ticket has the smallest integer before the slash on its Priority line. create_entities for that ticket's account, entityType "account", observations exactly ["most urgent"].
4. echo that ticket id.
Reply with exactly FINAL, a space, and the ticket id. No other text.`,
  },
];

/** Same agent, one changed prompt, so `cassette diff` has a real divergence. */
export const prioritySumRevised: Task = {
  id: "priority-sum-revised",
  title: "Sum ticket 1901's priority numbers",
  provider: "openai",
  model: "gpt-4o-mini",
  minToolCalls: 3,
  maxTurns: 8,
  maxTokens: 300,
  tools: ["read_text_file", "get-sum", "write_file", "search_nodes"],
  prompt: `${SYSTEM}

Runbook:
1. read_text_file path "queue/ticket-1901.txt".
2. get-sum with a 4 and b 1.
3. write_file path "out/priority-1901.txt" and content "5\\n".
4. search_nodes with query "priority".
Reply exactly:
FINAL 5`,
};

export const SERVER_NAMES = ["filesystem", "memory", "everything"] as const;
