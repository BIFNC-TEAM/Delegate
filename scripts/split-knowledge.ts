// Offline helper for a local UTF-8 TXT / Markdown copy. No database, upload,
// parser service or model. Require a new destination directory for every run.
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, resolve, join } from "node:path";
import { KNOWLEDGE_FILE_BYTES, splitKnowledgeVolumes } from "../packages/domain/src/knowledge-limits";

async function main() {
  const [input, output] = process.argv.slice(2);
  if (!input || !output || !/\.(txt|md)$/i.test(input)) {
    throw new Error("用法：tsx scripts/split-knowledge.ts <本机 UTF-8 文本或 Markdown> <新目录>");
  }
  const source = resolve(input);
  const metadata = await stat(source);
  if (!metadata.isFile() || metadata.size > KNOWLEDGE_FILE_BYTES) throw new Error("请选择不超过 150 MiB 的普通文件。");
  const bytes = await readFile(source);
  const text = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes);
  const volumes = splitKnowledgeVolumes(text);
  if (volumes.join("") !== text) throw new Error("分卷校验失败。");
  const destination = resolve(output);
  const stem = [...basename(source, extname(source))].slice(0, 60).join("");
  await mkdir(destination, { mode:0o700 });
  for (const [index, part] of volumes.entries()) {
    const name = stem + "-part-" + String(index + 1).padStart(3, "0") + extname(source);
    await writeFile(join(destination, name), part, { encoding:"utf8", flag:"wx", mode:0o600 });
  }
  console.log(`本机已生成 ${volumes.length} 份分卷，未上传。请检查段落边界与内容后再按需关联。`);
}

main().catch(error => {
  console.error(error?.code === "EEXIST" ? "目标已存在，请指定一个新目录。" :
    error?.code ? "无法读取或写入本机文件，请检查文件、编码与目录。" : error.message);
  process.exitCode = 1;
});
