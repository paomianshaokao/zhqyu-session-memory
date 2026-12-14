import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { createHarness, dateStamp } from "./helpers.mjs";

const h = await createHarness();
after(() => h.close());

const update = (input, sessionID) => h.tools.zhqyu_memory_update.execute(input, { sessionID });
const read = (input, sessionID) => h.tools.zhqyu_memory_read.execute(input, { sessionID });

test("saves the outline to MEMORY.md", async () => {
  await update({ outline: "构建登录模块并补齐集成测试" }, "ses_write");
  const memory = await h.readMemory("ses_write");
  assert.match(memory, /## 大纲/);
  assert.match(memory, /构建登录模块并补齐集成测试/);
  assert.match(memory, /## 目录/);
});

test("keeps the stored outline when only a journal entry is sent", async () => {
  await update({ outline: "主线任务保持不变" }, "ses_sticky");
  await update({ outline: "主线任务保持不变", journal: "## 10:20 补充一条日志\n- 细节" }, "ses_sticky");
  const memory = await h.readMemory("ses_sticky");
  assert.equal(memory.match(/主线任务保持不变/g).length, 1);
});

test("redacts credentials before persisting", async () => {
  await update(
    { outline: "配置接口，password: hunter2secret，token=abc123456789，Bearer abcdefghijklmnop" },
    "ses_secret",
  );
  const memory = await h.readMemory("ses_secret");
  assert.doesNotMatch(memory, /hunter2secret/);
  assert.doesNotMatch(memory, /abc123456789/);
  assert.doesNotMatch(memory, /abcdefghijklmnop/);
  assert.match(memory, /\[REDACTED\]/);
});

test("builds a TOC from real headings, skipping filler and literal newlines", async () => {
  const day = "2026-11-20";
  const journal = join(h.sessionDir("ses_toc"), "journal");
  await mkdir(journal, { recursive: true });
  await writeFile(
    join(journal, `${day}.md`),
    [
      `# ${day}`,
      "",
      "## 09:10 验收清单 Excel 定稿",
      "- 三项目一行",
      "",
      "## 21:35",
      "修复 WPS 不换行问题，改用 inlineStr。",
      "",
      "## 22:00 概括",
      "- 实际做了材料重组和备份",
      "",
    ].join("\n"),
  );
  await writeFile(join(journal, `${day}-2.md`), `# ${day} 分片\n\n## 23:10 新增分目录\\n- 检查了整体目录\n`);

  await update({ outline: "TOC 测试", journal: "## 21:00 今日\n- x" }, "ses_toc");
  const memory = await h.readMemory("ses_toc");

  assert.match(memory, /验收清单 Excel 定稿/);
  assert.match(memory, /修复 WPS 不换行问题/);
  assert.doesNotMatch(memory, /\| 概括/);
  assert.match(memory, /实际做了材料重组和备份/);
  assert.match(memory, /新增分目录/);
  assert.doesNotMatch(memory, /新增分目录\\n/);
  // Shard 2 of the same day must not sort before the base file.
  assert.ok(memory.indexOf(`${day} |`) < memory.indexOf(`${day}-2 |`), "shard order wrong");
});

test("falls back when a heading is a decorated filler word", async () => {
  const day = "2026-11-24";
  const journal = join(h.sessionDir("ses_filler"), "journal");
  await mkdir(journal, { recursive: true });
  await writeFile(
    join(journal, `${day}.md`),
    [
      `# ${day}`,
      "",
      "## 10:00 当前阶段概括",
      "- 实际完成了登录页改造",
      "",
      "## 11:00 9 模块 PPT 验收总结",
      "- 细节",
      "",
    ].join("\n"),
  );

  await update({ outline: "空标题测试", journal: "## 09:00 今日\n- x" }, "ses_filler");
  const memory = await h.readMemory("ses_filler");

  assert.match(memory, /实际完成了登录页改造/);
  assert.doesNotMatch(memory, /当前阶段概括/);
  assert.match(memory, /9 模块 PPT 验收总结/);
});

test("keeps only the latest five entries of a busy day", async () => {
  const day = "2026-11-21";
  const journal = join(h.sessionDir("ses_many"), "journal");
  await mkdir(journal, { recursive: true });
  const entries = Array.from({ length: 7 }, (_, index) => `## 1${index}:00 第${index}项工作\n- x`);
  await writeFile(join(journal, `${day}.md`), `# ${day}\n\n${entries.join("\n\n")}\n`);

  await update({ outline: "多条日志", journal: "## 09:00 今日\n- x" }, "ses_many");
  const memory = await h.readMemory("ses_many");

  assert.doesNotMatch(memory, /第0项工作/);
  assert.doesNotMatch(memory, /第1项工作/);
  for (const index of [2, 3, 4, 5, 6]) assert.match(memory, new RegExp(`第${index}项工作`));
});

test("migrates a legacy eight-section memory into outline plus journal", async () => {
  const dir = h.sessionDir("ses_legacy");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "MEMORY.md"),
    [
      "# Session Memory",
      "",
      "## Goal",
      "旧目标",
      "",
      "## Current status",
      "已完成一半",
      "",
      "## Decisions",
      "- 采用方案 A",
      "",
    ].join("\n"),
  );

  await update({ outline: "新的大纲" }, "ses_legacy");
  const memory = await h.readMemory("ses_legacy");
  assert.match(memory, /## 大纲\n新的大纲/);
  assert.doesNotMatch(memory, /## Goal/);

  const day = await read({ date: dateStamp() }, "ses_legacy");
  assert.match(day.content, /迁移前的状态摘要/);
  assert.match(day.content, /采用方案 A/);
});

test("reads a journal day and searches keywords", async () => {
  await update({ outline: "检索测试", journal: "## 11:00 部署脚本迁移\n- 使用 deploy.sh" }, "ses_read");
  const day = await read({ date: "today" }, "ses_read");
  assert.match(day.content, /部署脚本迁移/);

  const found = await read({ query: "deploy.sh" }, "ses_read");
  assert.match(found.content, /deploy\.sh/);
});
