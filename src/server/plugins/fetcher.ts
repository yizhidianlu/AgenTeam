/**
 * fetcher.ts — Resolve a ResolvedPluginSource into an in-memory ExtractedTree.
 *
 * For remote sources we reuse skills/tarball-fetcher.ts (GitHub or raw zip,
 * SSRF-guarded, size-capped, manual-redirect-validated). For local sources
 * we walk the directory or extract a ZIP and produce the same `ExtractedTree` shape so the
 * downstream installer can stay source-agnostic.
 *
 * Local-directory limits mirror the tarball limits (100MB / 10,000 files / 10MB
 * per file) to keep "drop a project folder by mistake" failures predictable.
 */

import { existsSync, lstatSync, statSync } from 'fs';

import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  extractZipInMemory,
  fetchSkillZip,
  TarballFetchError,
  type ExtractedTree,
} from '../skills/tarball-fetcher';
import { LocalTreeReadError, readLocalDirectoryTree, readLocalRegularFile } from '../skills/local-tree-reader';
import type { ResolvedPluginSource } from './url-resolver';

export class PluginFetchError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 500) {
    super(message);
    this.name = 'PluginFetchError';
    this.statusCode = statusCode;
  }
}

/** Single entrypoint — discharges any source into an ExtractedTree. */
export async function fetchPluginTree(src: ResolvedPluginSource): Promise<ExtractedTree> {
  if (src.kind === 'remote') {
    try {
      return await fetchSkillZip(src.tarball);
    } catch (err) {
      if (err instanceof TarballFetchError) {
        throw new PluginFetchError(err.message, err.statusCode);
      }
      throw err;
    }
  }
  let sourceStat;
  try {
    sourceStat = lstatSync(src.absolutePath);
  } catch {
    throw new PluginFetchError(`本地路径不存在：${src.absolutePath}`, 404);
  }

  if (sourceStat.isSymbolicLink()) {
    throw new PluginFetchError('拒绝从 symlink/junction 导入：请使用其指向的真实路径', 400);
  }

  try {
    if (sourceStat.isDirectory()) {
      return readLocalDirectoryTree(src.absolutePath, { symlinkPolicy: 'skip' });
    }

    if (!sourceStat.isFile()) {
      throw new PluginFetchError(`本地路径不是目录或普通文件：${src.absolutePath}`, 400);
    }

    const extension = extname(src.absolutePath).toLocaleLowerCase('en-US');
    if (extension !== '.zip') {
      throw new PluginFetchError(
        `不支持的本地文件类型“${extension || '(无扩展名)'}”；请提供本地文件夹或 .zip 压缩包`,
        400,
      );
    }

    const localFile = readLocalRegularFile(src.absolutePath);
    return {
      files: extractZipInMemory(localFile.buffer),
      sourceUrl: pathToFileURL(localFile.path).href,
    };
  } catch (error) {
    if (error instanceof PluginFetchError) throw error;
    if (error instanceof LocalTreeReadError || error instanceof TarballFetchError) {
      throw new PluginFetchError(error.message, error.statusCode);
    }
    throw error;
  }
}

/** Lightweight existence check (used by store to detect "directory was deleted externally") */
export function pluginInstallPathExists(installPath: string): boolean {
  try {
    return statSync(installPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Check whether `installPath` is currently a "broken symlink" — exists per
 * lstat but the target is gone. We MUST unlink before any write/cp operation
 * because Node v24's cpSync calls std::filesystem::equivalent which throws
 * an uncaught C++ exception on dangling symlinks and aborts the sidecar
 * (see pit_of_success.md#fs-utils for the v0.2.5 repro).
 */
export function isBrokenSymlink(p: string): boolean {
  let lst;
  try {
    lst = lstatSync(p);
  } catch {
    return false;
  }
  if (!lst.isSymbolicLink()) return false;
  // exists() follows symlinks — if it returns false on a symlink, it's broken
  return !existsSync(p);
}
