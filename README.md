## cloud-pc-templates-sdk to interact with the running login modes, vectordb and agents

<img width="1565" height="557" alt="image" src="https://github.com/user-attachments/assets/2f864b40-89ff-41ef-8e20-70f376102830" />

Steps:
1. Launch a login mode:
```
npx cloud-pc-templates ai login loginMode ollamalocal
```
2. Create a new project and install the dependency
```
mkdir new-app
cd new-app
npm init -y
npm install cloud-pc-templates-sdk
```
3. Then implement the code in index.js
```javascript
let { Sdk }  = require("cloud-pc-templates-sdk");
async function main() {
    let sdk = new Sdk("ollamalocal");
    let response = await sdk.chat("Hello");
    console.log(response);
}
main();
```
  or for streaming
```javascript
let { Sdk }  = require("cloud-pc-templates-sdk");
async function main() {
    let sdk = new Sdk("ollamalocal");
    await sdk.chat("Hello",null,(token) => {
        process.stdout.write(token);
    });
}
main();
```
### The second argument for sdk.chat() is model id passing that null takes the first model from the list of model returned by the login mode.


## For vector db use below steps 

1. Start vector db
```
npx cloud-pc-templates@latest ai agents startVectorDb
```
2. Create new app add dependency 
```
mkdir new-app
cd new-app
npm init -y
npm install cloud-pc-templates-sdk
```
3. create index.js with below content
```javascript
let { Sdk }  = require("cloud-pc-templates-sdk");
async function main() {
    let sdk = new Sdk("ollamalocal");
    let response1 = await sdk.getVectorDbApiDocSuggestion("Create a java application");
    console.log("vector db suggestion",response1);
    let response2 = await sdk.getVectorDbApiDocSuggestion("Create a java application","text");
    console.log("vector db suggestion text",response2);
}
main();
```

## For agents use the following
1. Start all agents 
```
npx cloud-pc-templates ai agents startAllOn linux
```
  or for windows
```
npx cloud-pc-templates@latest ai agents startAllOn docker
```
2. Create new app add dependency 
```
mkdir new-app
cd new-app
npm init -y
npm install cloud-pc-templates-sdk
```
3. create agents.js with below content and run
```javascript
let { Sdk }  = require("cloud-pc-templates-sdk");
async function main() {
    let sdk = new Sdk("ollamalocal");
    let health = await sdk.getAllAgents().healthcheck();
    console.log("Agents Health", health);
    let agent = sdk.getAgentById('web-explorer');
    let apiDoc = await agent.getApiDoc();
    console.log("Agent API Doc", apiDoc);
    let agentApiHitInsights = await agent.getApiHitInsights();
    console.log("Agent API Insights", agentApiHitInsights);
}
main();
```

### output:

<img width="915" height="443" alt="image" src="https://github.com/user-attachments/assets/1261bb62-6b2a-4ed5-a3d5-b1566ef0b2d7" />

## Added 'sdk.callAgent' to call an agent with a prompt, the first argument here is the model-id and second one is the prompt. Model ids can be found in agents.mjs
Steps:
1. Start any loginmode, e.g. ollamacloud
   ```
   npx cloud-pc-templates ai login loginMode ollamacloud
   ```
2. Start all agents
   ```
   npm cloud-pc-templates ai agents startAllOn linux
   ```
   Or for windows, run the below
   ```
   npm cloud-pc-templates ai agents startAllOn docker
   ```
3. Start the vector db
   ```
   npx cloud-pc-templates ai agents startVectorDb
   ```
4. create a new app and in it create an agentcall.js like below
   ```
   mkdir new-app
   cd new-app
   npm init -y
   npm install cloud-pc-templates-sdk
   ```
   File content:
   ```javascript
   let { Sdk } = require("cloud-pc-templates-sdk");
   async function main() {
       let sdk = new Sdk("ollamacloud");
       sdk.setSelectedModel("gpt-oss:120b");
       let agentResponse = await sdk.callAgent(
           'playwright connector',
           'Go to https://cloud-pc-templates.com/ and tell me what all you see'
       );
       console.log(agentResponse);
   }
   main();
   ```
### Sample output:

<img width="1296" height="1006" alt="image" src="https://github.com/user-attachments/assets/a546b84b-d1f6-4d67-8512-6a15a5d75b33" />

# Latest addition is orchestrator api(chatAgentMode function), try it with steps below:

 ```
   mkdir new-app
   cd new-app
   npm init -y
   npm install cloud-pc-templates-sdk
   ```
   File content:
   ```javascript
   llet { Sdk }  = require("cloud-pc-templates-sdk");
async function main() {
    let sdk = new Sdk("ollamacloud");
    sdk.setSelectedModel('gpt-oss:120b');
    let response = await sdk.chatAgentMode("create an spring java project with test apis",(whatIsBeingDone)=>{
        console.log("I am asking the agent to ",whatIsBeingDone);
    });
    console.log(response);
    let history = sdk.getChatHistory();
    console.log(history);
}
main();
   ```
### Sample output:

<img width="1369" height="708" alt="image" src="https://github.com/user-attachments/assets/818ff252-90aa-49de-82bc-1b5c55a1a63b" />

## For systemone models there is a SystemOne class which can be used like below

1. Launch a login mode:
```
npx cloud-pc-templates ai login loginMode ollamalocal
```

2. Setup:
 ```
   mkdir new-app
   cd new-app
   npm init -y
   npm install cloud-pc-templates-sdk
```

File content:

```javascript
let { Sdk } = require("cloud-pc-templates-sdk");
async function main() {
    let sdk = new Sdk("ollamalocal");
    let systemOne = sdk.getSystemOne();
    console.log("available models: ",await systemOne.getAvailableSystemOneModels());
    let questions = {
        "label": {
            "type": "choice",
            "instructions": "Which label fits this ticket?",
            "criteria": {
                "billing": "Payments and refunds",
                "bug": "Software errors",
                "account": "Login and account access"
            }
        }
    };
    let response = await systemOne.infer(
        "tev1:0.8b",
        "Our checkout has returned 500 errors since 9am.",
        questions
    );
    console.log("model response",response);
    console.log("probabilities",response?.answers?.label?.probabilities);
}
main();
```

Output:
<img width="1373" height="529" alt="image" src="https://github.com/user-attachments/assets/dc85801d-5c18-45c4-b342-b4cc20058fe4" />

Refer this post for limitations of this mode: https://lnkd.in/p/dM-D3qGh
Basically it's that at this point ollama doesn't have a any systemone cloud model, so you need ollama installed locally and a systemone model already pulled to use this.

---

## Complete Orchestration Reference (`sdk.chatAgentMode` → `Orchestrator.orchestrate`)

This section documents the full orchestration pipeline implemented across [sdk.mjs](./sdk.mjs), [orchestrator.mjs](./orchestrator.mjs), [mcpOrchestratorClient.mjs](./mcpOrchestratorClient.mjs), [agentCallResolver.mjs](./agentCallResolver.mjs), [safeParseJson.mjs](./safeParseJson.mjs), [vectordb.mjs](./vectordb.mjs), [systemone.mjs](./systemone.mjs), and [agents.mjs](./agents.mjs).

### Entry Point: `sdk.chatAgentMode(message, onStream = null)`

1. Appends `{ role: "user", content: message }` to `this.messageHistory` (with metadata `{ timestamp, modelUsed, agentHistory: null }`).
2. If `this.selectedModel` is unset, resolves the first model from `this.loginMode.getFirstModel()`. Throws if none are available.
3. Instantiates `new Orchestrator(this, this.loginMode)`.
4. Calls `await orchestrator.orchestrate(message, this.messageHistory, onStream)`, returning `{ msg, history }`.
5. Strips outer `[DONE:...]` or `[ERROR:...]` wrapper via `extractMarkerContent(finalMarker.msg)`.
6. Appends `{ role: "assistant", content }` to `this.messageHistory`, storing a copy of `finalMarker.history` in `messageHistoryMetaData[index].agentHistory`.
7. Returns `content`.
8. If an uncaught error escapes inside `chatAgentMode`, it logs the error, calls `onStream("[ERROR:" + errText + "]", null)` (if provided), appends `{ role: "assistant", content: errText }` to history, and returns `errText`.

### Constants & Limits

| Constant | Value | File | Purpose |
| --- | --- | --- | --- |
| `MAX_STEPS` | `20` | `orchestrator.mjs` | Maximum orchestration loop iterations per request |
| `MAX_CONSECUTIVE_FAILURES` | `4` | `orchestrator.mjs` | Stops and emits `[ERROR:...]` after 4 consecutive failed steps |
| `MAX_DECISION_REPAIRS` | `1` | `orchestrator.mjs` | Self-repair retries when the decision LLM returns invalid JSON/shape |
| `MAX_DUPLICATE_MCP_CALLS` | `3` | `orchestrator.mjs` | Blocks identical MCP `(agentId, toolName, stableArgs)` after 3 executions |
| `MAX_DUPLICATE_MCP_FAILURES` | `2` | `orchestrator.mjs` | Blocks identical MCP call after 2 failures |
| `DECISION_HISTORY_TOTAL_BUDGET` | `36000` chars | `orchestrator.mjs` | Total budget for rendered prior steps in decision prompts |
| `DECISION_STEP_CAP` | `12000` chars | `orchestrator.mjs` | Per-step cap for older steps in decision prompts |
| `DECISION_RECENT_STEP_CAP` | `16000` chars | `orchestrator.mjs` | Per-step cap for the 2 most recent steps in decision prompts |
| `SYNTHESIS_HISTORY_TOTAL_BUDGET` | `60000` chars | `orchestrator.mjs` | Total budget for rendered steps in final synthesis prompt |
| `SYNTHESIS_STEP_CAP` | `24000` chars | `orchestrator.mjs` | Per-step cap for every step in final synthesis prompt |
| `MCP_PORT` | `3029` | `mcpOrchestratorClient.mjs` | Port for MCP server (`/health`, `/mcp/agents`, `/mcp`) |
| `MCP_PROBE_TIMEOUT_MS` | `1500` ms | `mcpOrchestratorClient.mjs` | Timeout for probe, `notifications/initialized`, and session `DELETE` |
| `MCP_AGENTS_TIMEOUT_MS` | `5000` ms | `mcpOrchestratorClient.mjs` | Timeout for `GET /mcp/agents` |
| `MCP_INIT_TIMEOUT_MS` | `10000` ms | `mcpOrchestratorClient.mjs` | Timeout for MCP `initialize` |
| `MCP_TOOL_TIMEOUT_MS` | `120000` ms | `mcpOrchestratorClient.mjs` | Timeout for MCP `tools/call` |
| `MAX_HISTORY_RESULT_CHARS` | `50000` chars | `mcpOrchestratorClient.mjs` | Cap for UI-facing MCP `displayResult` string |
| Vector DB `PORT` / `topK` | `4302` / `3` | `vectordb.mjs` | Endpoint suggestion lookup (`POST /query`) |
| `SYSTEM_ONE_MODELS` | `["nimble", "tev1", "tev1:1.4b", "tev1:0.8b"]` | `systemone.mjs` | Preference order for REST vector relevance gate |
| `SYSTEM_ONE_MAX_STATE_CHARS` | `5000` chars | `systemone.mjs` | Max state size sent to SystemOne before skipping |
| SystemOne `REQUEST_TIMEOUT_MS` | `15000` ms | `systemone.mjs` | Timeout per SystemOne call |
| SystemOne `FAILURE_THRESHOLD` / `COOLDOWN_MS` | `3` / `3600000` ms (1 hr) | `systemone.mjs` | Circuit breaker before disabling SystemOne temporarily |
| REST API call frequency block | `frequency > 5` | `sdk.mjs` | Blocks repeated identical non-empty REST calls after 5 executions (message says `"after 3 executions"`) |

### High-Level Flow

```mermaid
flowchart TD
    A["sdk.chatAgentMode(message, onStream)"] --> B["Push user message & ensure selectedModel"]
    B --> C["McpOrchestratorClient.probe() & fetchAgents() on :3029"]
    C --> D["Build unified catalog (deduplicate REST vs MCP, honor useSpeficAgentsOnly)"]
    D --> E{"activeMcp?"}
    E -- No --> F["VectorDB lookup (POST :4302/query, topK=3, non-fatal)"]
    E -- Yes --> G["Loop: step = 0 .. MAX_STEPS-1 (20)"]
    F --> G
    G --> H["decideNextStep() + parseDecision() (up to 1 self-repair)"]
    H -- Invalid after repair --> I["buildErrorMarker() -> [ERROR:...]"]
    H -- "kind: done" --> J{"internalSteps.length == 0?"}
    J -- Yes --> K["Return [DONE:direct]"]
    J -- No --> L["onStream('Preparing final response...') -> buildFinalResponse() -> [DONE:...]"]
    H -- "kind: error" --> I
    H -- "kind: call" --> M["onStream(whatIsBeingDone, history)"]
    M --> N{"activeMcp && resolveMcpDecision().isMcp?"}
    N -- Yes --> O["validateToolArgs() -> duplicate/failure guard -> mcpClient.executeStep()"]
    N -- No --> P["sdk.callAgent() -> AgentCallResolver -> agent.call() -> LLM summarize/error"]
    O --> Q["Append to history & internalSteps; update consecutiveFailures"]
    P --> Q
    Q --> R{"consecutiveFailures >= 4?"}
    R -- Yes --> I
    R -- No --> G
    G -- Exhausted MAX_STEPS --> I
    I --> S["finally: mcpClient.close() (if useMcp)"]
    K --> S
    L --> S
```

### Step-by-Step Execution

#### 1. MCP Discovery & Unified Catalog
- Creates `new McpOrchestratorClient(this.sdk.host)` targeting port `3029`:
  - `GET {baseUrl}/health` — considered available (`useMcp = true`) only if HTTP OK, `body.status === "UP"`, and `body.mcp === true` or `body.protocol === "model-context-protocol"`.
  - If available, calls `GET {baseUrl}/mcp/agents` and keeps agents where `enabled !== false`.
- Builds the unified `agentsCatalog`:
  - Starts with `restAgentList = allAgents.list()` and `isFiltered = Boolean(allAgents.isFiltered)` (set when `sdk.useSpeficAgentsOnly(agentIds)` was called).
  - If `useMcp && mcpClient.mcpAgents.length > 0`, calls `mcpClient.buildCatalog(restAgentList, { isFiltered })`:
    - When `isFiltered` is true, keeps only MCP agents whose ID matches an allowed REST ID, its `REST_TO_MCP_ID` mapping, or its normalized ID.
    - Deduplicates REST agents that have an enabled MCP counterpart using `REST_TO_MCP_ID` and normalized IDs:
      - `"angular connector"` → `"angular-agent"`
      - `"cve-search-connector"` → `"cve-search"`
      - `"file-explorer"` → `"file-explorer"`
      - `"git-explorer"` → `"git-explorer"`
      - `"http-request-connector"` → `"http-connector"`
      - `"java-maven-spring connector"` → `"java-maven-spring"`
      - `"nodejs-connector"` → `"node-connector"`
      - `"playwright connector"` → `"playwright"`
      - `"mysql connector"` → `"sql-connector"`
      - `"web-explorer"` → `"web-search"`
    - Re-indexes `agentMap` and `toolOwners` to the active catalog only.
  - `activeMcp` is `true` only when `hasMcpAgents` is true **and** at least one entry in `agentsCatalog` has `source === "mcp"`.
- Formats MCP catalogs compactly via `formatCatalogForPrompt()` using `formatToolSignature()`:
  ```text
  ### <agentId> [source: mcp] — <name>
  <description>
  Tools:
  - <toolName>(<param>*:<type> "<desc>", <opt>?:"a"|"b") — <tool description>

  ### <agentId> [source: rest] — <name>
  <description>
  ```
  When `activeMcp` is false, `JSON.stringify(agentsCatalog)` is embedded instead.

#### 2. Vector DB Context Lookup (REST-Only Path)
- Skipped when `activeMcp` is `true`.
- Otherwise calls `sdk.getVectorDbApiDocSuggestion(originalPrompt, "text")` (`POST {host}:4302/query` with `{ prompt, topK: 3 }`).
- `VectorDB.getSuggestion()` keeps only items with `metadata.chunkKind === "endpoint"`, sorts descending by `score`, and formats each entry with `Metadata: {"agentId","endpointMethod","endpointPath"}` plus the `text` field.
- Entries are joined with `\n---\n`. On empty result or error, falls back to `"(no relevant context found)"` without crashing.

#### 3. Orchestration Loop (`step = 0` to `MAX_STEPS - 1`)

##### a. Decision & Self-Repair
- Calls `decideNextStep()` up to `1 + MAX_DECISION_REPAIRS` (`2`) times.
- Infers via `this.loginMode.infer(this.sdk.getSelectedModel(), messages, null)` (non-streaming) and uses `(fullText || reasoningText || "").trim()`.
- Parses output via `parseDecision(raw)`:
  1. Parses JSON via `safeParseJson(text)` (strips markdown fences, slices first `{` to last `}`, attempts balanced-brace extraction, and falls back to `jsonrepair`).
  2. If JSON parsing fails or returns no object, checks `extractBareMarker(text)` for an embedded `[DONE:...]` or `[ERROR:...]` marker (supporting nested brackets).
  3. Maps `action === "done"` (or `whatIsBeingDone` wrapped in `[DONE:...]`) to `{ kind: "done", whatIsBeingDone, content }`.
  4. Maps `action === "error"` (or `whatIsBeingDone` wrapped in `[ERROR:...]`) to `{ kind: "error", whatIsBeingDone, content }`.
  5. Otherwise returns `{ kind: "call", action, whatIsBeingDone, agentId, source, toolName, toolArgs, taskPrompt }`.
- Validation before executing a call:
  - Missing `agentId` (and not `activeMcp && toolName`) triggers repair with:
    `Missing required "agentId" (and "toolName" for MCP calls).`
  - Empty response / non-object JSON triggers repair with:
    `Response was empty or not a valid JSON object.`
  - Parse error triggers repair with:
    `Failed to parse valid JSON: <error>`
  - Missing `whatIsBeingDone` defaults to `Running ${toolName} on ${agentId || "MCP agent"}` or `Running ${agentId}`.
- If no valid decision is obtained after repair, calls `buildErrorMarker()`, invokes `onStream(msg, history)`, and returns `{ msg, history }`.

##### b. Completion (`kind: "done"`) & Error (`kind: "error"`)
- If `kind === "done"`:
  - If `internalSteps.length === 0`: skips synthesis and returns `[DONE:<direct>]` where `<direct>` is `decision.content || stripOuterMarkerWrapper(decision.whatIsBeingDone, "DONE") || "Done."`.
  - If `internalSteps.length > 0`: calls `onStream("Preparing final response...", history)`, then `buildFinalResponse(originalPrompt, sdkHistory, internalSteps, decision.content)`.
  - Calls `onStream(msg, history)` and returns `{ msg, history }`.
- If `kind === "error"`:
  - Calls `buildErrorMarker(decision.content || "Orchestrator could not complete the request", internalSteps, originalPrompt)`.
  - Calls `onStream(msg, history)` and returns `{ msg, history }`.

##### c. Progress Stream & Routing
- Emits `onStream(decision.whatIsBeingDone, history)` before executing the chosen step.
- When `activeMcp` is true, calls `mcpClient.resolveMcpDecision(decision)`:
  - Respects explicit `source: "rest"` (when no `toolName` and either agent is not in MCP or has a REST counterpart via `MCP_TO_REST_ID`).
  - Routes to MCP if `source === "mcp"`, if `agentId` matches an MCP agent (exact, via `REST_TO_MCP_ID`, or normalized ID), or if `toolName` resolves across `toolOwners`/aliases.
  - Resolves tool names with: exact match → stripped agent prefixes (`<id>.`, `<id_with_underscores>_`, `<id>_`) → hyphen-to-underscore → camelCase aliases (`TOOL_NAME_ALIASES`: `git_filesByExtension`, `git_findByName`, `git_findByPartialName`, `git_readFiles`, `git_writeFile`, `git_deleteFile`, `git_createDir`, `git_renameFile`, `git_remoteUrl`) → case-insensitive match.
  - Returns explicit error strings for unknown MCP agent, missing `toolName`, or unknown tool.

##### d. MCP Execution Path
1. If `mcpResolution.error` is set, records failure in both `history` and `internalSteps` and increments `consecutiveFailures`.
2. **Client-side validation (`validateToolArgs`)**: validates `toolArgs` against the tool's `inputSchema` (object check, required fields, `additionalProperties: false`, `enum`, JSON primitive/container types, `minLength`/`maxLength`, array item `type`). On failure, records the error plus `Expected signature: <formatToolSignature(tool)>` without calling the MCP server.
3. **Duplicate / loop protection**: builds `callKey = "${agentId}|${toolName}|${stableArgsString(args)}"` (keys sorted recursively, `undefined` stripped).
   - Blocks if `prevFails >= 2` (`MAX_DUPLICATE_MCP_FAILURES`) or `prevCalls >= 3` (`MAX_DUPLICATE_MCP_CALLS`).
   - Increments `mcpCallCounts` before execution and `mcpCallFailures` on failure.
4. **Streamable HTTP execution (`mcpClient.executeStep` → `callTool`)**:
   - Opens session lazily via `POST /mcp` (`initialize`, protocolVersion `"2024-11-05"`, `clientInfo.name: "cloud-pc-templates-sdk-orchestrator"`), reads `mcp-session-id` header, drains body, and sends best-effort `notifications/initialized`.
   - Calls `POST /mcp` with JSON-RPC `tools/call` and `mcp-session-id`.
   - On HTTP `404`, clears `sessionId` and retries once transparently.
   - Supports both `application/json` and `text/event-stream` (SSE parsed by `readSse()`).
   - Extracts `result.content` text blocks and parses JSON-like text via `tryParseJson()`.
   - Detects failures via `detectToolFailure()` (JSON-RPC error, `result.isError === true`, `error` field, `errorMessage`, or `ok/success/buildSuccess === false` / `failed === true`), aggregating `errorSummary` (up to 15), `hint`, `details` (up to 400 chars), and `stderr` tail (up to 500 chars).
   - **No intermediate LLM summarization**: raw structured result is stored in `internalSteps[i].rawResult`, and `formatResultForHistory()` formats the UI-safe `displayResult` (pretty JSON fenced if within `50000` chars, compact JSON otherwise, truncated with head marker).
   - Resets `consecutiveFailures = 0` on success; increments on failure.

##### e. REST Execution Path (`sdk.callAgent` + `AgentCallResolver`)
1. Validates `decision.agentId` and `taskPrompt = decision.taskPrompt || decision.whatIsBeingDone`.
2. Calls `this.sdk.callAgent(decision.agentId, taskPrompt, history, apiCallFrequency)`:
   - Looks up agent in `Agents` (throws `"Agent not found"` if missing).
   - Checks `GET {host}:{port}/health` (`status === "UP"`). If down, returns `{ errorMessage: "<name> isn't running...", retryable: true }`.
   - Ensures `this.selectedModel` is set.
   - **Resolves HTTP call (`AgentCallResolver.resolveAgentCall`)**:
     - *Attempt 1 (vector DB)*: queries `POST {host}:4302/query` (`topK: 3`). If non-empty context is returned, runs `isContextRelevant()` using SystemOne (`inferUsingTopPrioritySystemOneModel`); skips vector context only if SystemOne explicitly returns `"no"` (if SystemOne is unavailable, too large, timed out, or circuit-broken, fails open to `true`). If relevant, calls LLM (`askForStructuredCallUsingLlm`) with prior orchestration `history` and vector context. Accepts result if it has string `httpMethod` and string `path`.
     - *Attempt 2 (full API doc fallback)*: fetches `GET {host}:{port}/apidoc` and calls `askForStructuredCallUsingLlm` again. Throws if still unresolvable.
     - Note: `askForStructuredCallUsingSystemOne()` exists in `agentCallResolver.mjs` but is commented out because SystemOne can only return choices, not dynamic values like `path`.
     - On resolution error, returns `buildAgentError(prompt, null, resolveError)`.
   - **Frequency guard (`trackApiCallFrequency`)**: tracks calls that have non-empty query string, `params`/`queryParams`, or `body` using key `${METHOD}|${path}|${base64(method|path|stablePayloadString)}`. If `frequency > 5`, returns `{ errorMessage: "Repeated API call blocked after 3 executions: ...", retryable: false, blockedRepeatedCall: true, apiCallKey, frequency }`.
   - **Executes request (`agent.call`)**: sends HTTP request with `Content-Type: application/json` and JSON-stringified body (if non-null). Requires `response.ok` and JSON response body.
   - **Summarizes or formats error**:
     - On success: returns `summarizeAgentResponse(prompt, structured, agentResponse)` (LLM prose reply).
     - On error: returns `buildAgentError(prompt, structured, callError)` (`{ errorMessage, retryable }`).
3. Orchestrator treats a REST result as failed if it throws OR returns an object with a string `errorMessage`. Updates `history`, `internalSteps`, and `consecutiveFailures`.

##### f. Failure Cap, Max Steps & Cleanup
- If `consecutiveFailures >= MAX_CONSECUTIVE_FAILURES` (`4`), calls `buildErrorMarker("Agent <agentId> failed 4 times in a row: <reason>", internalSteps, originalPrompt)`, emits via `onStream`, and returns `{ msg, history }`.
- If the loop finishes all `20` steps without `done`/`error`, calls `buildErrorMarker("Orchestration exceeded maximum steps (20) without completing", internalSteps, originalPrompt)`, emits via `onStream`, and returns `{ msg, history }`.
- In `finally`, if `useMcp` is true, calls `mcpClient.close()`, sending a best-effort `DELETE /mcp` with `mcp-session-id`.

### Prompt Formatting & Context Budgeting

- **`formatConversationHistory(sdkHistory)`**: excludes the final entry (because it is the current `originalPrompt`), keeps only `role === "user" | "assistant"`, formats each as `ROLE: <content>` joined by `\n`. Returns `"(none)"` when there are `<= 1` messages.
- **`formatStepsForPrompt(internalSteps, { totalBudget, stepCap, recentStepCap })`**:
  - Returns `"(none yet)"` if empty.
  - Iterates **newest-first** so the most recent steps keep full detail when budget tightens.
  - The 2 newest steps use `recentStepCap` (`16000` in decision mode, `24000` in synthesis mode); older steps use `stepCap` (`12000` / `24000`), bounded by `Math.max(400, totalBudget - used)`.
  - Each block is formatted as:
    ```text
    Step <n> [OK|FAILED]: {"step":<n>,"status":"ok"|"failed","source":"mcp"|"rest","agentId":"...","toolName":"...","toolArgs":{...},"taskPrompt":"...","durationMs":<ms>}
    Error: <errorMessage, capped at min(2000, cap)>
    Result: <serialized rawResult, capped at max(300, cap - headerLength)>
    ```
    (`toolName` included if present; `toolArgs` included if defined and `source === "mcp"`; `taskPrompt` and `durationMs` included if present; `Error` only when `!step.ok && step.errorMessage`; `Result` only when `rawResult !== undefined`.)
- **`truncateKeepHeadTail(text, maxChars)`**: if `text.length > maxChars`, keeps ~72% head and ~28% tail (with 60 chars reserved) separated by:
  `\n...[truncated <omitted> chars — middle omitted]...\n`

### Verbatim Prompts

#### 1. Orchestrator Decision System Prompt — Common Rules

Included in both MCP and REST-only system prompts:

```text
CORE EXECUTION RULES:
1. Plan multi-step work carefully, but execute exactly ONE atomic step per turn. Use the actual outputs returned by earlier steps (exact names, paths, IDs, URLs, table schemas, branch names, errors) as inputs for later steps.
2. Check EVERY requirement in the original user request before deciding you are done. Do NOT stop early after a discovery, setup, or intermediate step if the user asked you to create, modify, query, build, verify, or fetch additional items.
3. Do NOT repeat extra calls once ALL requested information or actions are genuinely complete and present in the step results.
4. Stay in scope. Do not perform destructive or unrequested cleanup/deletion/reset actions unless the user explicitly asked for them.
5. If the user's request is genuinely ambiguous and cannot be safely acted on without missing details, finish with action "done" and ask clear, concise clarification questions in finalNotes.
6. If a step fails (status "failed" or an error field), read the exact error carefully and adapt:
   - Missing/invalid parameters or wrong path/name → fix parameters or inspect first (e.g., list projects/repos/files/tables, rescan).
   - Service/DB not ready or setup required → call the appropriate health/setup tool first before retrying.
   - Build/command error → read the exact compiler/stderr errors and fix the root cause before rebuilding.
   - Never blindly repeat the exact same failing call.
   - Only finish with action "error" after reasonable adaptation attempts fail or no available agent/tool has the required capability.
7. Never fabricate tool outputs, file contents, query results, or success claims.
8. When ALL parts of the user's request are fulfilled, emit action "done" immediately — a dedicated final writer will compile the complete, detailed response directly from every step's raw result, so you do NOT need to cram full data into JSON.
```

#### 2. Orchestrator Decision System Prompt — MCP Mode (`activeMcp === true`)

```text
You are an autonomous task orchestrator choosing the single next step to fulfill a user's request using MCP and REST agents.

AVAILABLE AGENTS:
<mcpClient.formatCatalogForPrompt(agentsCatalog)>

MCP TOOL RULES:
- Parameter syntax: `name*:type` is REQUIRED, `name?:type` is optional. Enum values are shown as `"a"|"b"`.
- Use the EXACT `agentId` and EXACT `toolName` listed under that agent's `Tools:` section. Never invent tool names or parameter names.
- Every argument in `toolArgs` must match the tool's parameter names and types.
- Prefer direct, specific tools over generic ones (e.g., inspect before editing, check status/setup if a service fails).
- Notice each agent's `[source: mcp]` or `[source: rest]` tag and set `source` accordingly.

<CORE EXECUTION RULES above>

RESPONSE FORMAT:
Respond with ONLY a single raw JSON object (no markdown fences, no commentary outside JSON) in EXACTLY ONE of these shapes:
1. Call an MCP tool:
   {"action":"mcp","whatIsBeingDone":"short present-tense status","agentId":"<mcp agent id>","source":"mcp","toolName":"<exact tool name>","toolArgs":{...},"taskPrompt":"<concise description of what this call achieves>"}
2. Call a REST agent:
   {"action":"rest","whatIsBeingDone":"short present-tense status","agentId":"<rest agent id>","source":"rest","taskPrompt":"<ONE atomic instruction for that agent>"}
3. Task fully complete (or asking user for clarification / answering directly without tools):
   {"action":"done","whatIsBeingDone":"short summary of completion","finalNotes":"<optional: key takeaway, or full clarification/answer if no tools were called>"}
4. Cannot proceed / fatal error:
   {"action":"error","whatIsBeingDone":"clear explanation of why the request could not be completed"}
```

#### 3. Orchestrator Decision System Prompt — REST-Only Mode (`activeMcp === false`)

```text
You are an autonomous task orchestrator choosing the single next step to fulfill a user's request using a set of agents.

AVAILABLE AGENTS:
<JSON.stringify(agentsCatalog)>

RELEVANT CONTEXT:
<vectorContext>

<CORE EXECUTION RULES above>

RESPONSE FORMAT:
Respond with ONLY a single raw JSON object (no markdown fences, no commentary outside JSON) in EXACTLY ONE of these shapes:
1. Call an agent next:
   {"action":"rest","whatIsBeingDone":"short present-tense status","agentId":"<id>","taskPrompt":"<ONE atomic instruction for that agent>"}
2. Task fully complete (or asking user for clarification / answering directly without tools):
   {"action":"done","whatIsBeingDone":"short summary of completion","finalNotes":"<optional: key takeaway, or full clarification/answer if no tools were called>"}
3. Cannot proceed / fatal error:
   {"action":"error","whatIsBeingDone":"clear explanation of why the request could not be completed"}
```

#### 4. Orchestrator Decision User Message (`decideNextStep`)

Sections are joined with `\n\n` (the `IMPORTANT` block is appended only on self-repair attempt):

```text
Prior conversation:
<formatConversationHistory(sdkHistory)>

Current user request:
<originalPrompt>

Steps taken for current request (<internalSteps.length>/20):
<formatStepsForPrompt(internalSteps)>

IMPORTANT — YOUR PREVIOUS RESPONSE WAS INVALID:
<repairFeedback>
Return a single valid raw JSON object matching one of the allowed shapes.
```

#### 5. Final Response Synthesis Prompt (`buildFinalResponse`)

**System message:**
```text
You write the final response to the user after executing one or more actions on their behalf.
Rules:
- Answer the user's original request directly, thoroughly, and accurately using ONLY facts present in the step outputs and conversation.
- Preserve ALL key details verbatim: exact names, IDs, paths, URLs, numbers, counts, dates, versions, commit hashes, CVE details, SQL rows, HTTP status codes, build results, and relevant code or command outputs.
- Do NOT omit important items, silently summarize away rows/fields, or drop warnings/errors.
- If any step failed or a task was only partially completed, clearly state what succeeded and what failed (with the exact reason). Never claim a failed step succeeded.
- Format clearly in Markdown (use tables, bullet lists, or fenced code blocks where appropriate).
- Do NOT mention internal orchestration mechanics (like 'source: mcp', 'JSON-RPC', 'toolArgs', or 'internalSteps').
- Return ONLY the final answer text — do NOT wrap it in JSON or in [DONE:...].
```

**User message** (the `Completion note:` section is omitted if `completionNote` is empty):
```text
Prior conversation:
<formatConversationHistory(sdkHistory)>

Original user request:
<originalPrompt>

Completion note:
<completionNote>

Executed steps and exact results:
<formatStepsForPrompt(internalSteps, { totalBudget: 60000, stepCap: 24000, recentStepCap: 24000 })>
```

If LLM synthesis fails or returns empty text, falls back to `completionNote`, or all `ok` steps' `rawResult` joined with `\n\n`, or `"Task completed."`, wrapped in `[DONE:...]`.

#### 6. Orchestration Error Summary Prompt (`buildErrorMarker`)

**System message:**
```text
You write concise, friendly, accurate end-user error summaries for an application orchestrator. Explain what the request was trying to do, why it could not finish (including key actionable details like missing tools, invalid paths, or build errors), and what work was already completed. Use plain language, avoid raw stack traces and internal plumbing names unless helpful to the user. Do not invent missing outcomes or claim failed work succeeded. Respond with 2-4 short sentences as plain text, with no markdown fences, JSON, or [ERROR:] wrapper.
```

**User message:**
```text
Original request:
<originalPrompt || "Not provided">

Failure reason:
<reason>

Completed steps:
<JSON.stringify(completedSteps)>

Failed steps:
<JSON.stringify(failures)>
```

Strips any accidental markdown code fences and outer `[ERROR:...]` wrapper before returning `"[ERROR:" + userSummary + "]"`. On LLM failure/empty output, returns a fallback listing `reason` and completed steps (or `"No steps completed before failure."`).

#### 7. REST Agent Call Resolver Prompts (`agentCallResolver.mjs`)

Used only when a step executes on the REST path via `sdk.callAgent()`:

- **HTTP Call Resolution (`askForStructuredCallUsingLlm`)**
  - *System message:*
    ```text
    You are an API call resolver for an internal agent SDK.
    Given API documentation/context and a user request, determine the exact HTTP call needed.
    Respond with ONLY raw JSON, no markdown fences, no commentary.
    If the call can be determined, respond with exactly this shape:
    {"httpMethod": "GET|POST|PUT|DELETE|PATCH", "path": "/path/with?query=params", "body": <object or null>}
    If the provided context does NOT contain enough information to determine the correct call, respond with exactly:
    {"warning": "short explanation of what information is missing"}
    ```
  - *Prior step messages* (one `role: "user"` message per entry in `history`):
    ```text
    Prior orchestration step:
    <JSON.stringify({ agentId, taskPrompt, result, error })>
    ```
  - *Final user message:*
    ```text
    API context:
    <apiContext>

    User request:
    <prompt>
    ```

- **Vector Context Relevance Gate (`isContextRelevant`, SystemOne)**
  - *State* (`Agent description:` line is included only if `agent.getDescription` is defined):
    ```text
    Target agent: <agent.getId()>
    Agent description: <agent.getDescription()>

    Retrieved API documentation:
    <context.substring(0, 2000)>

    User request:
    <prompt>
    ```
  - *Questions:*
    ```json
    {
      "relevant": {
        "type": "choice",
        "instructions": "Does the retrieved API documentation describe an endpoint of the target agent that can fulfil the user request? Answer no if the documentation belongs to a different system or domain than the request.",
        "criteria": {
          "yes": "Documentation matches the target agent and the requested operation",
          "no": "Documentation is for a different system/domain or unrelated to the request"
        }
      }
    }
    ```

- **REST Agent Response Summarizer (`summarizeAgentResponse`)**
  - *System message:*
    ```text
    You are an assistant that just performed an action on behalf of the user via an internal agent.
    The agent call below was executed and returned a raw JSON/text result.
    Reply to the user's original request as if you carried out the action yourself — do not mention the agent, the API call, JSON, or any internal plumbing.
    Do NOT omit any important information present in the agent's response — include all relevant details, data points, values, and findings from the result.
    Attempted call:
    <JSON.stringify(structured)>

    Agent response:
    <JSON.stringify(agentResponse)>
    ```
  - *User message:* `<prompt>`

- **REST Agent Error Formatter (`buildAgentError`)**
  - *System message:*
    ```text
    You are an error formatter for an agent orchestrator.
    Given the original request, the API call that was attempted, and the raw error returned,
    respond with ONLY raw JSON, no markdown fences, no commentary, in exactly this shape:
    {"errorMessage": "concise human-readable error summary", "retryable": true|false}
    ```
  - *User message:*
    ```text
    Original request:
    <prompt>

    Attempted call:
    <JSON.stringify(structured)>

    Raw error:
    <rawError>
    ```

### History Structures & `onStream` Events

- **`history`** (returned in `{ msg, history }` and stored on `messageHistoryMetaData[i].agentHistory`):
  - MCP success: `{ agentId, taskPrompt, source: "mcp", toolName, result: displayResult }`
  - MCP failure: `{ agentId, taskPrompt, source: "mcp", toolName, error: errorMessage, result: "Failed: " + errorMessage }`
  - REST success/error object: `{ agentId, taskPrompt, result: agentResult }`
  - REST thrown error / missing fields: `{ agentId, taskPrompt, error: errorMessage }`
- **`internalSteps`** (internal to `orchestrate()` for decision & synthesis prompts):
  - `{ ok, source, agentId, toolName?, toolArgs?, taskPrompt, durationMs?, rawResult?, errorMessage? }`
- **`onStream(status, history)` calls during orchestration:**
  1. `onStream(decision.whatIsBeingDone, history)` — immediately before executing each tool/agent call.
  2. `onStream("Preparing final response...", history)` — before `buildFinalResponse()` when `internalSteps.length > 0`.
  3. `onStream("[DONE:...]", history)` or `onStream("[ERROR:...]", history)` — on terminal completion, explicit error, repair exhaustion, consecutive failure cap, or `MAX_STEPS` exhaustion.
  4. `onStream("[ERROR:...]", null)` — only when an unexpected exception escapes inside `sdk.chatAgentMode()`.
