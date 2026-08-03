import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRecords, extractToolResultChars, extractToolUseIdMap, toToolResultRecords } from "./parser.js";

// JSONL 1行分の最小有効レコード
const VALID_LINE = JSON.stringify({
  type: "assistant",
  timestamp: "2026-06-28T00:00:00.000Z",
  sessionId: "test-session",
  cwd: "/tmp",
  message: {
    model: "claude-haiku-4-5-20251001",
    usage: { input_tokens: 10, output_tokens: 5 },
  },
});

function makeTmpLogDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-test-"));
  const projectDir = path.join(dir, "project1");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "session.jsonl"), VALID_LINE + "\n");
  return dir;
}

// 壊れた JSONL 行（JSON.parse 失敗）
const BROKEN_LINE = "{ this is not valid json }";

// 対象外行（typeが assistant でない）
const SKIP_LINE = JSON.stringify({
  type: "user",
  timestamp: "2026-06-28T00:00:00.000Z",
  sessionId: "test-session",
  cwd: "/tmp",
  message: { content: "hello" },
});

describe("loadRecords - isSidechain", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  it("isSidechain: true を含む行は records に isSidechain: true として伝播する", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-sidechain-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const sidechainLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      isSidechain: true,
      message: {
        model: "claude-haiku-4-5-20251001",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), sidechainLine + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { records } = await loadRecords();
      expect(records).toHaveLength(1);
      expect(records[0].isSidechain).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("isSidechain フィールドが欠損している行は isSidechain: false になる", async () => {
    const tmpDir = makeTmpLogDir();
    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { records } = await loadRecords();
      expect(records).toHaveLength(1);
      expect(records[0].isSidechain).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("loadRecords - キャッシュ作成の TTL 内訳", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  // usage.cache_creation を持つ 1 行だけのログを作り、records[0] を返す。
  async function loadWithCacheCreation(cacheCreation) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-cache-ttl-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1000 };
    if (cacheCreation) usage.cache_creation = cacheCreation;
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: { model: "claude-haiku-4-5-20251001", usage },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");
    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { records } = await loadRecords();
      return records[0];
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("ephemeral_5m_input_tokens を cacheCreate5m として読む", async () => {
    const r = await loadWithCacheCreation({
      ephemeral_5m_input_tokens: 600,
      ephemeral_1h_input_tokens: 400,
    });
    expect(r.cacheCreate5m).toBe(600);
  });

  it("ephemeral_1h_input_tokens を cacheCreate1h として読む", async () => {
    const r = await loadWithCacheCreation({
      ephemeral_5m_input_tokens: 600,
      ephemeral_1h_input_tokens: 400,
    });
    expect(r.cacheCreate1h).toBe(400);
  });

  it("1h が正なら cache1h=true（TTL 判定用フラグ）", async () => {
    const r = await loadWithCacheCreation({ ephemeral_1h_input_tokens: 400 });
    expect(r.cache1h).toBe(true);
  });

  it("1h のみで5mキーが無い行は cacheCreate5m が null（0ではない）", async () => {
    const r = await loadWithCacheCreation({ ephemeral_1h_input_tokens: 400 });
    expect(r.cacheCreate5m).toBeNull();
  });

  it("5m のみなら cache1h=false", async () => {
    const r = await loadWithCacheCreation({ ephemeral_5m_input_tokens: 1000 });
    expect(r.cache1h).toBe(false);
  });

  it("cache_creation が無い行は cacheCreate1h=0, cache1h=false", async () => {
    const r = await loadWithCacheCreation(null);
    expect(r.cacheCreate1h).toBe(0);
    expect(r.cache1h).toBe(false);
  });

  // cacheCreate5m は「内訳なし」と「5m が実際に0トークン」を区別する必要がある。
  // 0 にすると costOf/aggregate.js の差分推定フォールバックが働かず、
  // キャッシュ書き込みコストが消失するため null にする（下の pricing.js 側テストで検証）。
  it("cache_creation が無い行は cacheCreate5m が null（差分推定を有効にするため0にしない）", async () => {
    const r = await loadWithCacheCreation(null);
    expect(r.cacheCreate5m).toBeNull();
  });
});

describe("loadRecords - 解析品質メタデータ", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  it("loadRecords() が { parsedLines, skippedLines, parseErrors, unreadableFiles } を返すか", async () => {
    // Arrange: 正常行1、壊れた行1、対象外行1 を含むファイルを作成
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-quality-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const content = [VALID_LINE, BROKEN_LINE, SKIP_LINE].join("\n") + "\n";
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), content);

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const result = await loadRecords();

      // records は正常な assistant 行のみ（VALID_LINE の 1 件）
      expect(result.records).toHaveLength(1);
      // parsedLines は JSON.parse 成功行数（正常行 + 対象外行 = 2）
      expect(result.parsedLines).toBe(2);
      // parseErrors は JSON.parse エラー行数（壊れた行 = 1）
      expect(result.parseErrors).toBe(1);
      // skippedLines = parsedLines - records.length = 2 - 1 = 1（対象外行）
      expect(result.skippedLines).toBe(1);
      // unreadableFiles はファイルオープン失敗数（0）
      expect(result.unreadableFiles).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });


  it("空ファイルの場合 parsedLines=0, parseErrors=0, skippedLines=0", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-quality-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), "");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const result = await loadRecords();

      expect(result.parsedLines).toBe(0);
      expect(result.parseErrors).toBe(0);
      expect(result.skippedLines).toBe(0);
      expect(result.unreadableFiles).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("複数のファイルが存在する場合、各ファイルのメタデータが正確に集計される", async () => {
    // Arrange: 複数の JSONL ファイルを作成
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-quality-test-"));
    const project1 = path.join(tmpDir, "project1");
    const project2 = path.join(tmpDir, "project2");
    fs.mkdirSync(project1, { recursive: true });
    fs.mkdirSync(project2, { recursive: true });

    // project1: 正常行 + 壊れた行 + 対象外行
    const project1Content = [VALID_LINE, BROKEN_LINE, SKIP_LINE].join("\n") + "\n";
    fs.writeFileSync(path.join(project1, "session.jsonl"), project1Content);

    // project2: 正常行のみ
    fs.writeFileSync(path.join(project2, "session.jsonl"), VALID_LINE + "\n");

    const previousLogsDir = process.env.CLAUDE_LOGS_DIR;
    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const result = await loadRecords();

      // records: 正常行 2 件（project1 の VALID_LINE + project2 の VALID_LINE）
      expect(result.records).toHaveLength(2);
      // parsedLines: JSON.parse 成功行数（project1: 2行 + project2: 1行）
      expect(result.parsedLines).toBe(3);
      // parseErrors: JSON.parse エラー行数（project1: 1行）
      expect(result.parseErrors).toBe(1);
      // skippedLines: parsedLines - records.length = 3 - 2 = 1
      expect(result.skippedLines).toBe(1);
      // fileCount: 2 ファイル
      expect(result.fileCount).toBe(2);
      // unreadableFiles: 0（エラーなし）
      expect(result.unreadableFiles).toBe(0);
    } finally {
      if (previousLogsDir === undefined) {
        delete process.env.CLAUDE_LOGS_DIR;
      } else {
        process.env.CLAUDE_LOGS_DIR = previousLogsDir;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("loadRecords - compaction markers", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  it("isCompactSummary: true の行から compactions にセッションIDが集積される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-compaction-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const compactionLine = JSON.stringify({
      type: "user",
      message: { role: "user", content: "compacted" },
      isCompactSummary: true,
      uuid: "u1",
      timestamp: "2026-06-27T12:00:46.676Z",
      sessionId: "session-a",
      cwd: "/tmp",
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), compactionLine + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { compactions } = await loadRecords();
      expect(compactions).toHaveLength(1);
      expect(compactions[0].sessionId).toBe("session-a");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("type: summary の行も compactions として集積される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-compaction-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const summaryLine = JSON.stringify({
      type: "summary",
      sessionId: "session-b",
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), summaryLine + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { compactions } = await loadRecords();
      expect(compactions).toHaveLength(1);
      expect(compactions[0].sessionId).toBe("session-b");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("同一セッションで複数回圧縮された場合、複数件のcompactionsが積まれる（カウントはaggregate側の責務）", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-compaction-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line1 = JSON.stringify({ type: "user", isCompactSummary: true, sessionId: "session-c" });
    const line2 = JSON.stringify({ type: "user", isCompactSummary: true, sessionId: "session-c" });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line1 + "\n" + line2 + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { compactions } = await loadRecords();
      expect(compactions).toHaveLength(2);
      expect(compactions.every((c) => c.sessionId === "session-c")).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("圧縮マーカーが存在しないログでは compactions が空配列になる", async () => {
    const tmpDir = makeTmpLogDir();
    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { compactions } = await loadRecords();
      expect(compactions).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("isCompactSummary: true でも sessionId が無い行は compactions に含まれない", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-compaction-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({ type: "user", isCompactSummary: true });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { compactions } = await loadRecords();
      expect(compactions).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("差分読み込みでも複数ファイルにまたがって compactions が蓄積される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-compaction-test-"));
    const project1 = path.join(tmpDir, "project1");
    const project2 = path.join(tmpDir, "project2");
    fs.mkdirSync(project1, { recursive: true });
    fs.mkdirSync(project2, { recursive: true });
    fs.writeFileSync(
      path.join(project1, "session.jsonl"),
      JSON.stringify({ type: "user", isCompactSummary: true, sessionId: "s1" }) + "\n"
    );
    fs.writeFileSync(
      path.join(project2, "session.jsonl"),
      JSON.stringify({ type: "summary", sessionId: "s2" }) + "\n"
    );

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { compactions } = await loadRecords();
      expect(compactions).toHaveLength(2);
      expect(compactions.map((c) => c.sessionId).sort()).toEqual(["s1", "s2"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("loadRecords - CLAUDE_LOGS_DIR", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  it("CLAUDE_LOGS_DIR が設定されていればそのディレクトリを読む", async () => {
    const tmpDir = makeTmpLogDir();
    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { records, fileCount } = await loadRecords();
      expect(fileCount).toBe(1);
      expect(records).toHaveLength(1);
      expect(records[0].model).toBe("claude-haiku-4-5-20251001");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("CLAUDE_LOGS_DIR が存在しないパスでも空結果を返す（例外にならない）", async () => {
    process.env.CLAUDE_LOGS_DIR = "/nonexistent/path/parser-test-99999";
    const { records, fileCount } = await loadRecords();
    expect(records).toEqual([]);
    expect(fileCount).toBe(0);
  });

  it("CLAUDE_LOGS_DIR が空文字列の場合はデフォルト（~/.claude/projects）にフォールバックする", async () => {
    const expectedDir = path.join(os.homedir(), ".claude", "projects");
    // 実在する ~/.claude/projects を丸ごと読むと、ログ量によっては数秒かかりタイムアウトする。
    // 検証したいのは「どのディレクトリを読みに行くか」だけなので、走査結果は空に差し替える。
    const spy = vi.spyOn(fs, "readdirSync").mockReturnValue([]);
    process.env.CLAUDE_LOGS_DIR = "";
    try {
      await loadRecords();
      expect(spy).toHaveBeenCalledWith(expectedDir, { withFileTypes: true });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("loadRecords - toolUseRecords", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  it("Agent の tool_use から toolName, subagentType, description が抽出される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          {
            type: "tool_use",
            id: "toolu_xxx",
            name: "Agent",
            input: { subagent_type: "Explore", description: "コードを探す" },
          },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].toolName).toBe("Agent");
      expect(toolUseRecords[0].subagentType).toBe("Explore");
      expect(toolUseRecords[0].description).toBe("コードを探す");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Skill の tool_use から toolName, skill 名が抽出される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          {
            type: "tool_use",
            id: "toolu_yyy",
            name: "Skill",
            input: { skill: "codebase-onboarding" },
          },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].toolName).toBe("Skill");
      expect(toolUseRecords[0].skill).toBe("codebase-onboarding");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("1メッセージに複数の tool_use ブロックがある場合、すべて toolUseRecords に含まれる", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Agent",
            input: { subagent_type: "Explore", description: "探す" },
          },
          {
            type: "tool_use",
            id: "toolu_2",
            name: "Skill",
            input: { skill: "tdd-workflow" },
          },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(2);
      expect(toolUseRecords[0].toolName).toBe("Agent");
      expect(toolUseRecords[1].toolName).toBe("Skill");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("text content のみで tool_use を含まない行では toolUseRecords が増えない", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [{ type: "text", text: "hello" }],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Agent/Skill 以外の tool_use（例: Bash）は toolUseRecords に含まれない", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "ls" } },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("toToolUseRecords は Read の file_path と toolUseId を保持する", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          { type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: "/tmp/x.txt" } },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].toolName).toBe("Read");
      expect(toolUseRecords[0].filePath).toBe("/tmp/x.txt");
      expect(toolUseRecords[0].toolUseId).toBe("toolu_read1");
      expect(toolUseRecords[0].sessionId).toBe("test-session");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Read の input.file_path が欠落している場合、filePath は null になる", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          { type: "tool_use", id: "toolu_read2", name: "Read", input: {} },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].toolName).toBe("Read");
      expect(toolUseRecords[0].filePath).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("mcp__ プレフィックスの tool_use から serverName, mcpTool が抽出される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          {
            type: "tool_use",
            id: "toolu_mcp1",
            name: "mcp__ccd_session__mark_chapter",
            input: { chapter: "intro" },
          },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].toolName).toBe("mcp__ccd_session__mark_chapter");
      expect(toolUseRecords[0].serverName).toBe("ccd_session");
      expect(toolUseRecords[0].mcpTool).toBe("mark_chapter");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("サーバー名に UUID・ハイフンを含む mcp__ tool_use でも serverName が正しく分離される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          {
            type: "tool_use",
            id: "toolu_mcp2",
            name: "mcp__944da724-fa9e-43cd-bfa8-b1b2d3f6acfb__create_draft",
            input: {},
          },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].serverName).toBe("944da724-fa9e-43cd-bfa8-b1b2d3f6acfb");
      expect(toolUseRecords[0].mcpTool).toBe("create_draft");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Agent/Skill の tool_use には serverName/mcpTool が付与されない（undefined）", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          {
            type: "tool_use",
            id: "toolu_agent",
            name: "Agent",
            input: { subagent_type: "Explore" },
          },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].serverName).toBeUndefined();
      expect(toolUseRecords[0].mcpTool).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("tool_use を含む行でも、既存の usage レコード（records）の抽出には影響しない", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [
          { type: "tool_use", id: "toolu_xxx", name: "Agent", input: { subagent_type: "Explore" } },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { records, toolUseRecords } = await loadRecords();
      expect(records).toHaveLength(1);
      expect(records[0].input).toBe(10);
      expect(toolUseRecords).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("loadRecords() の戻り値に toolUseRecords フィールドが配列として存在する（tool_useが全くないログでも [] であること）", async () => {
    const tmpDir = makeTmpLogDir();
    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const result = await loadRecords();
      expect(Array.isArray(result.toolUseRecords)).toBe(true);
      expect(result.toolUseRecords).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("content が配列でない/存在しない行でも例外を投げず toolUseRecords は空配列になる", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-tooluse-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const lineNoContent = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: { model: "claude-haiku-4-5-20251001", usage: { input_tokens: 1, output_tokens: 1 } },
    });
    const lineStringContent = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: { model: "claude-haiku-4-5-20251001", content: "plain string content" },
    });
    fs.writeFileSync(
      path.join(projectDir, "session.jsonl"),
      lineNoContent + "\n" + lineStringContent + "\n"
    );

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("loadRecords - 差分読み込み（offsetState）", () => {
  let originalEnv;
  let tmpDir;
  let projectDir;
  let logFile;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-offset-test-"));
    projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    logFile = path.join(projectDir, "session.jsonl");
    process.env.CLAUDE_LOGS_DIR = tmpDir;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("空の offsetState を渡した場合、引数なし呼び出しと同じ挙動（フル読み込み）になる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const noArgResult = await loadRecords();
    const emptyMapResult = await loadRecords(new Map());

    expect(emptyMapResult.records).toHaveLength(noArgResult.records.length);
    expect(emptyMapResult.records).toHaveLength(1);
    expect(emptyMapResult.fileCount).toBe(noArgResult.fileCount);
    expect(emptyMapResult.parsedLines).toBe(noArgResult.parsedLines);
  });

  it("ファイルに変更がない場合、2回目の loadRecords 呼び出しは新規レコード0件を返す", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(1);

    const second = await loadRecords(offsetState);
    expect(second.records).toHaveLength(0);
  });

  it("2回の loadRecords 呼び出しの間にファイルが追記された場合、新規追加分のみを返す", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(1);

    fs.appendFileSync(logFile, VALID_LINE + "\n");

    const second = await loadRecords(offsetState);
    expect(second.records).toHaveLength(1);
  });

  it("読み込み後、offsetState に新しい offset と mtime が反映される", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");
    const expectedSize = fs.statSync(logFile).size;

    const offsetState = new Map();
    await loadRecords(offsetState);

    const entry = offsetState.get(logFile);
    expect(entry).toBeDefined();
    expect(entry.offset).toBe(expectedSize);
    expect(entry.mtimeMs).toBe(fs.statSync(logFile).mtimeMs);
  });

  it("改行なしの途中書き込み行（末尾未完了行）は消費されず、次回読み込みで丸ごと拾われる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(1);

    // 改行なしで部分行を追記（まだ書き込み中を想定）
    fs.appendFileSync(logFile, VALID_LINE);

    const second = await loadRecords(offsetState);
    expect(second.records).toHaveLength(0); // 未完了行は消費しない

    // 改行を追記して行を完成させる
    fs.appendFileSync(logFile, "\n");

    const third = await loadRecords(offsetState);
    expect(third.records).toHaveLength(1); // 完成した行が丸ごと拾われる
  });

  it("ファイルサイズがキャッシュ済み offset より縮小した場合（切り詰め）、offset 0 から再読み込みする", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n" + VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(2);

    // ファイルを切り詰めて短くする
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const second = await loadRecords(offsetState);
    expect(second.records).toHaveLength(1); // 0 から再読み込みされ、切り詰め後の内容を返す
  });

  it("ファイルの mtime が後退した場合（ローテーション/置換）、offset 0 から再読み込みする", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(1);

    const cachedEntry = offsetState.get(logFile);
    // 新しい内容で置換しつつ、mtime を過去に後退させる
    fs.writeFileSync(logFile, VALID_LINE + "\n" + VALID_LINE + "\n");
    const pastMtime = new Date(cachedEntry.mtimeMs - 60_000);
    fs.utimesSync(logFile, pastMtime, pastMtime);

    const second = await loadRecords(offsetState);
    expect(second.records).toHaveLength(2); // 0 から再読み込みされる
  });

  it("offsetState に存在しない新規ファイルは offset 0 から読み込まれる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(1);

    // 新規ファイルを追加
    const newFile = path.join(projectDir, "session2.jsonl");
    fs.writeFileSync(newFile, VALID_LINE + "\n" + VALID_LINE + "\n");

    const second = await loadRecords(offsetState);
    expect(second.records).toHaveLength(2); // 新規ファイルの全レコード
    expect(offsetState.has(newFile)).toBe(true);
  });

  it("差分読み込みで壊れたJSON行を追記した場合、parseErrorsが加算され、その行の分だけoffsetが前進して次回に持ち越されない", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(1);
    expect(first.parseErrors).toBe(0);

    // 壊れたJSON行を追記
    fs.appendFileSync(logFile, "{not valid json\n");

    const second = await loadRecords(offsetState);
    expect(second.records).toHaveLength(0);
    expect(second.parseErrors).toBe(1);

    const entry = offsetState.get(logFile);
    expect(entry.offset).toBe(fs.statSync(logFile).size); // 壊れた行の分もoffsetが進んでいる

    // さらに正常な行を追記しても、壊れた行が再カウントされない
    fs.appendFileSync(logFile, VALID_LINE + "\n");
    const third = await loadRecords(offsetState);
    expect(third.records).toHaveLength(1);
    expect(third.parseErrors).toBe(0);
  });

  it("差分読み込みでファイルが読み取り不能になった場合、unreadableFilesが加算され、offsetStateは更新されず次回リトライされる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.records).toHaveLength(1);
    const entryBefore = offsetState.get(logFile);

    // 2回目の読み込み中にファイルが削除される状況を再現する
    const originalStatSync = fs.statSync;
    const statSpy = vi.spyOn(fs, "statSync").mockImplementation((p, ...args) => {
      if (p === logFile) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return originalStatSync(p, ...args);
    });

    const second = await loadRecords(offsetState);
    expect(second.unreadableFiles).toBe(1);
    // offsetState は更新されない（stat 自体が失敗しているため、既存エントリのまま = 次回もこのファイルを対象にリトライされる）
    expect(offsetState.get(logFile)).toEqual(entryBefore);

    statSpy.mockRestore();

    // リトライで正しく読み込めることを確認
    fs.appendFileSync(logFile, VALID_LINE + "\n");
    const third = await loadRecords(offsetState);
    expect(third.records).toHaveLength(1);
    expect(third.unreadableFiles).toBe(0);
  });
});

describe("loadRecords - 切り詰め検知フラグ", () => {
  let originalEnv;
  let tmpDir;
  let projectDir;
  let logFile;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-truncation-test-"));
    projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    logFile = path.join(projectDir, "session.jsonl");
    process.env.CLAUDE_LOGS_DIR = tmpDir;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("ファイルが切り詰められた場合、truncationDetected が true になる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n" + VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.truncationDetected).toBe(false);

    // ファイルを切り詰めて短くする
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const second = await loadRecords(offsetState);
    expect(second.truncationDetected).toBe(true);
  });

  it("mtimeが後退した場合も truncationDetected が true になる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.truncationDetected).toBe(false);

    const cachedEntry = offsetState.get(logFile);
    fs.writeFileSync(logFile, VALID_LINE + "\n" + VALID_LINE + "\n");
    const pastMtime = new Date(cachedEntry.mtimeMs - 60_000);
    fs.utimesSync(logFile, pastMtime, pastMtime);

    const second = await loadRecords(offsetState);
    expect(second.truncationDetected).toBe(true);
  });

  it("通常の差分読み込み（追記のみ）では truncationDetected が false になる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.truncationDetected).toBe(false);

    fs.appendFileSync(logFile, VALID_LINE + "\n");

    const second = await loadRecords(offsetState);
    expect(second.truncationDetected).toBe(false);
  });

  it("新規ファイルのみの場合は truncationDetected が false になる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.truncationDetected).toBe(false);

    const newFile = path.join(projectDir, "session2.jsonl");
    fs.writeFileSync(newFile, VALID_LINE + "\n");

    const second = await loadRecords(offsetState);
    expect(second.truncationDetected).toBe(false);
  });

  it("複数ファイル中1つだけ切り詰められた場合でも truncationDetected が true になる", async () => {
    const logFile2 = path.join(projectDir, "session2.jsonl");
    fs.writeFileSync(logFile, VALID_LINE + "\n" + VALID_LINE + "\n");
    fs.writeFileSync(logFile2, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.truncationDetected).toBe(false);
    expect(first.records).toHaveLength(3);

    // logFile2 のみ追記（正常）、logFile は切り詰め
    fs.appendFileSync(logFile2, VALID_LINE + "\n");
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const second = await loadRecords(offsetState);
    expect(second.truncationDetected).toBe(true);
    // 切り詰められていない logFile2 の既存レコードも含め、全ファイル全件が返ること
    // (logFile: 1件 + logFile2: 2件 = 3件)
    expect(second.records).toHaveLength(3);

    // 以降の差分読み込みでも重複・欠落が起きないことを確認する
    fs.appendFileSync(logFile2, VALID_LINE + "\n");
    const third = await loadRecords(offsetState);
    expect(third.truncationDetected).toBe(false);
    expect(third.records).toHaveLength(1);
  });

  it("同一パスでファイルが削除→再作成され、inoが変わった場合、truncationDetected が true になる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.truncationDetected).toBe(false);

    const cachedEntry = offsetState.get(logFile);

    // 同一パスへの削除→再作成をシミュレートする。
    // 新ファイルが偶然、前回より大きいサイズ・新しい mtime を持つケースを想定するため、
    // stat の dev/ino だけを差し替えたオブジェクトを返すようモックする
    // （実ファイル操作でも inode は変わるが、ファイルシステム依存のため確実性を担保する）。
    fs.writeFileSync(logFile, VALID_LINE + "\n" + VALID_LINE + "\n");
    const realStat = fs.statSync(logFile);
    const originalStatSync = fs.statSync.bind(fs);
    const statSyncSpy = vi.spyOn(fs, "statSync").mockImplementation((p, ...args) => {
      if (p === logFile) {
        return {
          ...realStat,
          mtimeMs: cachedEntry.mtimeMs + 60_000,
          dev: cachedEntry.dev,
          ino: cachedEntry.ino + 1,
        };
      }
      return originalStatSync(p, ...args);
    });

    try {
      const second = await loadRecords(offsetState);
      expect(second.truncationDetected).toBe(true);
    } finally {
      statSyncSpy.mockRestore();
    }
  });

  it("同一パスでファイルが削除→再作成され、devが変わった場合も truncationDetected が true になる", async () => {
    fs.writeFileSync(logFile, VALID_LINE + "\n");

    const offsetState = new Map();
    const first = await loadRecords(offsetState);
    expect(first.truncationDetected).toBe(false);

    const cachedEntry = offsetState.get(logFile);

    // ino はそのまま、dev のみ差し替えて検証する（別デバイス/ファイルシステムへの差し替えを想定）
    fs.writeFileSync(logFile, VALID_LINE + "\n" + VALID_LINE + "\n");
    const realStat = fs.statSync(logFile);
    const originalStatSync = fs.statSync.bind(fs);
    const statSyncSpy = vi.spyOn(fs, "statSync").mockImplementation((p, ...args) => {
      if (p === logFile) {
        return {
          ...realStat,
          mtimeMs: cachedEntry.mtimeMs + 60_000,
          dev: cachedEntry.dev + 1,
          ino: cachedEntry.ino,
        };
      }
      return originalStatSync(p, ...args);
    });

    try {
      const second = await loadRecords(offsetState);
      expect(second.truncationDetected).toBe(true);
    } finally {
      statSyncSpy.mockRestore();
    }
  });
});

describe("loadRecords - thinking トークン近似", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  function writeAndLoad(tmpDir, line) {
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");
    process.env.CLAUDE_LOGS_DIR = tmpDir;
    return loadRecords();
  }

  it("thinkingブロックのテキスト長からthinkingTokensApproxをMath.ceil(chars/4)で算出する", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-thinking-test-"));
    const thinkingText = "a".repeat(40); // 40 chars -> ceil(40/4) = 10 tokens
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        usage: { input_tokens: 10, output_tokens: 50 },
        content: [{ type: "thinking", thinking: thinkingText }],
      },
    });

    try {
      const { records } = await writeAndLoad(tmpDir, line);
      expect(records).toHaveLength(1);
      expect(records[0].thinkingTokensApprox).toBe(10);
      expect(records[0].hasThinking).toBe(true);
      expect(records[0].thinkingBlockCount).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("複数のthinkingブロックがある場合、テキストを合算してから算出する", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-thinking-multi-test-"));
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        usage: { input_tokens: 10, output_tokens: 50 },
        content: [
          { type: "thinking", thinking: "a".repeat(20) },
          { type: "text", text: "final answer" },
          { type: "thinking", thinking: "b".repeat(20) },
        ],
      },
    });

    try {
      const { records } = await writeAndLoad(tmpDir, line);
      expect(records).toHaveLength(1);
      // 合算 40 chars -> ceil(40/4) = 10
      expect(records[0].thinkingTokensApprox).toBe(10);
      expect(records[0].hasThinking).toBe(true);
      expect(records[0].thinkingBlockCount).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("thinkingブロックが無い場合、hasThinking: false, thinkingTokensApprox: 0, thinkingBlockCount: 0", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-no-thinking-test-"));
    try {
      const { records } = await writeAndLoad(tmpDir, VALID_LINE);
      expect(records).toHaveLength(1);
      expect(records[0].thinkingTokensApprox).toBe(0);
      expect(records[0].hasThinking).toBe(false);
      expect(records[0].thinkingBlockCount).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("contentがない（配列でない）場合もthinking関連フィールドは0/falseになる", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-no-content-test-"));
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });

    try {
      const { records } = await writeAndLoad(tmpDir, line);
      expect(records).toHaveLength(1);
      expect(records[0].thinkingTokensApprox).toBe(0);
      expect(records[0].hasThinking).toBe(false);
      expect(records[0].thinkingBlockCount).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("redacted_thinkingブロックはhasThinking/thinkingBlockCountに反映されるがthinkingTokensApproxには寄与しない", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-redacted-thinking-test-"));
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "test-session",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [{ type: "redacted_thinking", data: "encrypted-blob" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });

    try {
      const { records } = await writeAndLoad(tmpDir, line);
      expect(records).toHaveLength(1);
      expect(records[0].thinkingTokensApprox).toBe(0);
      expect(records[0].hasThinking).toBe(true);
      expect(records[0].thinkingBlockCount).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ─── extractToolResultChars ──────────────────────────────────────────────

describe("extractToolResultChars", () => {
  it("文字列content -> その文字数を返す", () => {
    expect(extractToolResultChars("hello world")).toBe(11);
  });

  it("配列content（[{type:'text', text:'...'}]）-> textの文字数合計を返す", () => {
    const content = [
      { type: "text", text: "abc" },
      { type: "text", text: "defgh" },
    ];
    expect(extractToolResultChars(content)).toBe(8);
  });

  it("null -> 0文字扱い", () => {
    expect(extractToolResultChars(null)).toBe(0);
  });

  it("undefined -> 0文字扱い", () => {
    expect(extractToolResultChars(undefined)).toBe(0);
  });

  it("非対応形式（数値やオブジェクト単体）-> 0文字扱い", () => {
    expect(extractToolResultChars(12345)).toBe(0);
    expect(extractToolResultChars({ foo: "bar" })).toBe(0);
  });

  it("配列中にtext以外のtypeブロックが混ざっていても無視して合算する", () => {
    const content = [
      { type: "text", text: "abcd" },
      { type: "image", source: {} },
    ];
    expect(extractToolResultChars(content)).toBe(4);
  });

  it("空配列 -> 0文字", () => {
    expect(extractToolResultChars([])).toBe(0);
  });
});

// ─── extractToolUseIdMap ──────────────────────────────────────────────────

describe("extractToolUseIdMap", () => {
  it("assistant行のcontent[]内のtool_useブロックからid->nameを抽出する", () => {
    const obj = {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "toolu_1", name: "Read", input: {} },
          { type: "tool_use", id: "toolu_2", name: "Bash", input: {} },
        ],
      },
    };
    const map = extractToolUseIdMap(obj);
    expect(map.get("toolu_1")).toBe("Read");
    expect(map.get("toolu_2")).toBe("Bash");
  });

  it("assistant行でない場合は空Mapを返す", () => {
    const map = extractToolUseIdMap({ type: "user", message: { content: [] } });
    expect(map.size).toBe(0);
  });

  it("contentが配列でない場合は空Mapを返す", () => {
    const map = extractToolUseIdMap({ type: "assistant", message: { content: "plain" } });
    expect(map.size).toBe(0);
  });

  it("tool_use以外のブロックは無視する", () => {
    const obj = {
      type: "assistant",
      message: { content: [{ type: "text", text: "hi" }] },
    };
    const map = extractToolUseIdMap(obj);
    expect(map.size).toBe(0);
  });

  it("Agent/Skill/mcp__以外のツール（例: Read）も対象に含まれる（除外ロジックを持たない）", () => {
    const obj = {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "toolu_grep", name: "Grep", input: {} }] },
    };
    const map = extractToolUseIdMap(obj);
    expect(map.get("toolu_grep")).toBe("Grep");
  });
});

// ─── toToolResultRecords ──────────────────────────────────────────────────

describe("toToolResultRecords", () => {
  it("既知のtool_use_idに対応するtoolNameでtool_resultレコードを生成する", () => {
    const toolUseIdMap = new Map([["toolu_1", "Read"]]);
    const obj = {
      type: "user",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "s1",
      cwd: "/tmp",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "a".repeat(40) },
        ],
      },
    };
    const results = toToolResultRecords(obj, toolUseIdMap);
    expect(results).toHaveLength(1);
    expect(results[0].toolName).toBe("Read");
    expect(results[0].toolUseId).toBe("toolu_1");
    expect(results[0].tokensApprox).toBe(10); // ceil(40/4)
    expect(results[0].sessionId).toBe("s1");
  });

  it("未知のtool_use_idの場合はtoolName: 'unknown'になる", () => {
    const toolUseIdMap = new Map();
    const obj = {
      type: "user",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "s1",
      cwd: "/tmp",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_unknown", content: "abcd" }],
      },
    };
    const results = toToolResultRecords(obj, toolUseIdMap);
    expect(results).toHaveLength(1);
    expect(results[0].toolName).toBe("unknown");
  });

  it("tool_resultブロックが無い場合は空配列を返す", () => {
    const obj = {
      type: "user",
      message: { content: [{ type: "text", text: "hi" }] },
    };
    expect(toToolResultRecords(obj, new Map())).toEqual([]);
  });

  it("複数のtool_resultブロックがある場合、複数レコードを返す", () => {
    const toolUseIdMap = new Map([
      ["toolu_1", "Read"],
      ["toolu_2", "Bash"],
    ]);
    const obj = {
      type: "user",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "s1",
      cwd: "/tmp",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "abcd" },
          { type: "tool_result", tool_use_id: "toolu_2", content: "efgh" },
        ],
      },
    };
    const results = toToolResultRecords(obj, toolUseIdMap);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.toolName)).toEqual(["Read", "Bash"]);
  });

  it("user行でない場合は空配列を返す", () => {
    const obj = {
      type: "assistant",
      message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "abcd" }] },
    };
    expect(toToolResultRecords(obj, new Map())).toEqual([]);
  });

  it("contentが配列でない場合は空配列を返す", () => {
    const obj = { type: "user", message: { content: "plain string" } };
    expect(toToolResultRecords(obj, new Map())).toEqual([]);
  });
});

// ─── loadRecords 統合: toolResultRecords ──────────────────────────────────

describe("loadRecords - toolResultRecords", () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = process.env.CLAUDE_LOGS_DIR;
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.CLAUDE_LOGS_DIR;
    else process.env.CLAUDE_LOGS_DIR = originalEnv;
  });

  it("Read tool_use -> 対応するtool_resultが読み込まれ、toolResultRecordsにtoolName: 'Read'として反映される", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-toolresult-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const toolUseLine = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "s1",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [{ type: "tool_use", id: "toolu_read1", name: "Read", input: { file_path: "/tmp/x" } }],
      },
    });
    const toolResultLine = JSON.stringify({
      type: "user",
      timestamp: "2026-06-28T00:00:01.000Z",
      sessionId: "s1",
      cwd: "/tmp",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_read1", content: "x".repeat(400) }],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), toolUseLine + "\n" + toolResultLine + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolResultRecords } = await loadRecords();
      expect(toolResultRecords).toHaveLength(1);
      expect(toolResultRecords[0].toolName).toBe("Read");
      expect(toolResultRecords[0].tokensApprox).toBe(100); // ceil(400/4)
      expect(toolResultRecords[0].sessionId).toBe("s1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("loadRecords() の戻り値に toolResultRecords フィールドが配列として存在する（tool_resultが無いログでも []）", async () => {
    const tmpDir = makeTmpLogDir();
    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const result = await loadRecords();
      expect(Array.isArray(result.toolResultRecords)).toBe(true);
      expect(result.toolResultRecords).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("既存のtoToolUseRecords関連の挙動（Agent/Skillのみ抽出）は変わらない（回帰）", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-regression-test-"));
    const projectDir = path.join(tmpDir, "project1");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-06-28T00:00:00.000Z",
      sessionId: "s1",
      cwd: "/tmp",
      message: {
        model: "claude-haiku-4-5-20251001",
        content: [
          { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "ls" } },
          { type: "tool_use", id: "toolu_agent", name: "Agent", input: { subagent_type: "Explore" } },
        ],
      },
    });
    fs.writeFileSync(path.join(projectDir, "session.jsonl"), line + "\n");

    try {
      process.env.CLAUDE_LOGS_DIR = tmpDir;
      const { toolUseRecords } = await loadRecords();
      expect(toolUseRecords).toHaveLength(1);
      expect(toolUseRecords[0].toolName).toBe("Agent");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
