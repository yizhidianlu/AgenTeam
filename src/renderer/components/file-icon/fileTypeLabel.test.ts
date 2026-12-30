import { expect, it } from "vitest";
import { FILE_ICON_GLYPHS, resolveFileIconDescriptor, resolveFileTypeLabel } from "./index";

it.each([
  ["a.PDF", "PDF", "PDF"],
  ["a.docx", "Word", "W"],
  ["a.xlsx", "Excel", "X"],
  ["a.csv", "CSV", "CSV"],
  ["a.tsv", "TSV", "TSV"],
  ["a.pptx", "PPT", "P"],
  ["a.md", "Markdown", "MD"],
  ["a.txt", "TXT", "TXT"],
  ["a.log", "LOG", "TXT"],
  ["a.ts", "TypeScript", "TS"],
  ["a.d.ts", "TypeScript", "TS"],
  ["a.cjs", "JavaScript", "JS"],
  ["a.tsx", "React", "TSX"],
  ["a.py", "Python", "PY"],
  ["a.rs", "Rust", "RS"],
  ["a.json", "JSON", "{ }"],
  ["a.yaml", "YAML", "CFG"],
  ["a.toml", "TOML", "CFG"],
  [".env", "ENV", "CFG"],
  ["a.zip", "ZIP", "ZIP"],
  ["a.7z", "7Z", "ZIP"],
  ["a.TAR.GZ", "TAR.GZ", "ZIP"],
  ["a.mp3", "MP3", "MP3"],
  ["a.webm", "WEBM", "WEBM"],
  ["a.bin", "BIN", "BIN"],
  ["a.wasm", "WASM", "BIN"],
  ["a.weird", "WEIRD", "WEIR"],
  [".gitignore", "文件", "FILE"],
  [".npmrc", "文件", "FILE"],
  [".dockerignore", "文件", "FILE"],
  ["plain.", "文件", "FILE"],
  ["releases/v1.0/Dockerfile", "文件", "FILE"],
  ["releases\\v1.0\\plain", "文件", "FILE"],
  ["a.tar.bz2", "BZ2", "ZIP"],
  ["a.tar.xz", "XZ", "ZIP"],
  ["team \"report\" 1.PdF", "PDF", "PDF"],
  ["a.TaR.gZ", "TAR.GZ", "ZIP"],
  ["plain", "文件", "FILE"],
  ["folder.pdf", "文件夹", ""],
])("labels %s using its registered tone", (name, label, badge) => {
  const folder = name === "folder.pdf";
  const { iconId } = resolveFileIconDescriptor({ name, nodeKind: folder ? "directory" : "file" });
  expect(resolveFileTypeLabel(name, { folder })).toEqual({
    tone: FILE_ICON_GLYPHS[iconId].tone, label, badge,
  });
});
