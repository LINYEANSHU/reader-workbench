import { readFile, readdir, lstat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import type { WorkspaceService } from '../workspaces/service.js';
import type { WorkspaceId } from '../../../contracts/src/ids.js';
const extensions = new Set(['.md', '.markdown', '.txt', '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.png', '.jpg', '.jpeg', '.webp']);
const internal = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage', 'outputs', '__pycache__']);
const sensitive = /(?:^|[._ -])(?:secret|secrets|credential|credentials|password|passwords|token|tokens|private[-_ ]?key|api[-_ ]?key)(?:[._ -]|$)/i;
const sensitiveFileExact = new Set(['.env', '.npmrc', '.netrc', '.pypirc', 'id_rsa', 'id_ed25519', 'id_dsa', 'id_ecdsa']);
const sensitiveFileExt = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
type Rule = {
    prefix: string;
    filter: Ignore;
};
export interface DiscoveryOptions {
    outputDirectory?: string;
}
function normalizeRelativePath(input: string): string {
    return input
        .replaceAll('\\', '/')
        .replace(/\/{2,}/g, '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/^\/+|\/+$/g, '');
}
function normalizeOutputDirectory(outputDirectory?: string): string {
    return normalizeRelativePath(outputDirectory ?? 'outputs');
}
function isOutputDirectoryPath(relativePath: string, outputDir: string): boolean {
    if (!outputDir)
        return false;
    const pathLower = relativePath.toLowerCase();
    const outLower = outputDir.toLowerCase();
    return pathLower === outLower || pathLower.startsWith(outLower + '/');
}
export function isSensitiveWorkspaceFile(relativePath: string): boolean {
    const normalized = normalizeRelativePath(relativePath);
    if (!normalized)
        return false;
    const base = normalized.split('/').at(-1)?.toLowerCase() ?? '';
    if (!base)
        return false;
    return sensitiveFileExact.has(base) || base.startsWith('.env.') || sensitiveFileExt.test(base);
}
async function readIgnoreFile(directory: string, filename: '.gitignore' | '.readerignore'): Promise<Ignore | null> {
    try {
        const file = join(directory, filename);
        if ((await lstat(file)).isSymbolicLink())
            return null;
        const filter = ignore({ ignorecase: process.platform === 'win32' });
        filter.add(await readFile(file, 'utf8'));
        return filter;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            throw error;
        return null;
    }
}
function evaluateReaderRules(name: string, directory: boolean, readerRules: Rule[]): 'ignored' | 'unignored' | 'none' {
    let decision: 'ignored' | 'unignored' | 'none' = 'none';
    for (const rule of readerRules) {
        const rel = rule.prefix ? name.slice(rule.prefix.length + 1) : name;
        const value = rule.filter.test(rel + (directory ? '/' : ''));
        if (value.ignored)
            decision = 'ignored';
        else if (value.unignored)
            decision = 'unignored';
    }
    return decision;
}
function evaluateGitRules(name: string, directory: boolean, gitRules: Rule[]): boolean {
    let excluded = false;
    for (const rule of gitRules) {
        const rel = rule.prefix ? name.slice(rule.prefix.length + 1) : name;
        const value = rule.filter.test(rel + (directory ? '/' : ''));
        if (value.ignored)
            excluded = true;
        else if (value.unignored)
            excluded = false;
    }
    return excluded;
}
function isDiscoveryIgnored(name: string, directory: boolean, gitRules: Rule[], readerRules: Rule[]): boolean {
    const readerDecision = evaluateReaderRules(name, directory, readerRules);
    if (readerDecision === 'ignored')
        return true;
    if (readerDecision === 'unignored')
        return false;
    return evaluateGitRules(name, directory, gitRules);
}
export async function isWorkspacePathIgnored(root: string, relativePath: string, directory = false): Promise<boolean> {
    const normalized = normalizeRelativePath(relativePath);
    if (!normalized)
        return false;
    const parts = normalized.split('/');
    if (parts.some(part => { const low = part.toLowerCase(); return low === '.git' || low === '.reader-workbench'; }))
        return true;
    const readerRules: Rule[] = [];
    for (let index = 0; index < parts.length; index++) {
        const prefix = parts.slice(0, index).join('/');
        const filter = await readIgnoreFile(join(root, ...parts.slice(0, index)), '.readerignore');
        if (filter)
            readerRules.push({ prefix, filter });
        const relative = parts.slice(0, index + 1).join('/');
        const isDir = index < parts.length - 1 ? true : directory;
        const decision = evaluateReaderRules(relative, isDir, readerRules);
        if (decision === 'ignored')
            return true;
    }
    return false;
}
export async function allowedWorkspaceSource(workspaces: WorkspaceService, id: WorkspaceId, name: string, signal: AbortSignal, options: DiscoveryOptions = {}) {
    const normalized = normalizeRelativePath(name);
    if (!normalized)
        return false;
    const parts = normalized.split('/');
    const outputDir = normalizeOutputDirectory(options.outputDirectory);
    if (parts.some(part => !part || part.startsWith('.') || internal.has(part.toLowerCase())) || isOutputDirectoryPath(normalized, outputDir) || isSensitiveWorkspaceFile(normalized) || !extensions.has(extname(normalized).toLowerCase()) || sensitive.test(parts.at(-1)!))
        return false;
    const workspace = await workspaces.get(id), gitRules: Rule[] = [], readerRules: Rule[] = [];
    for (let index = 0; index < parts.length; index++) {
        signal.throwIfAborted();
        const dir = join(workspace.root, ...parts.slice(0, index));
        const prefix = parts.slice(0, index).join('/');
        const gitFilter = await readIgnoreFile(dir, '.gitignore');
        if (gitFilter)
            gitRules.push({ prefix, filter: gitFilter });
        const readerFilter = await readIgnoreFile(dir, '.readerignore');
        if (readerFilter)
            readerRules.push({ prefix, filter: readerFilter });
        const relative = parts.slice(0, index + 1).join('/'), info = await lstat(join(workspace.root, ...parts.slice(0, index + 1)));
        if (info.isSymbolicLink() || isDiscoveryIgnored(relative, info.isDirectory(), gitRules, readerRules))
            return false;
        if (index === parts.length - 1 && (!info.isFile() || info.size > 64 * 1024 * 1024))
            return false;
    }
    await workspaces.resolvePath(id, normalized, 'read');
    return true;
}
export async function discoverWorkspace(workspaces: WorkspaceService, id: WorkspaceId, signal: AbortSignal, options: DiscoveryOptions = {}) {
    const files: string[] = [], skipped: Array<{
        relativePath: string;
        reason: string;
    }> = [], gitRules: Rule[] = [], readerRules: Rule[] = [];
    const outputDir = normalizeOutputDirectory(options.outputDirectory);
    let visited = 0;
    const visit = async (relative: string) => {
        signal.throwIfAborted();
        const path = await workspaces.resolvePath(id, relative, 'read');
        const gitFilter = await readIgnoreFile(path, '.gitignore');
        const readerFilter = await readIgnoreFile(path, '.readerignore');
        if (gitFilter)
            gitRules.push({ prefix: relative, filter: gitFilter });
        if (readerFilter)
            readerRules.push({ prefix: relative, filter: readerFilter });
        try {
            for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
                signal.throwIfAborted();
                if (++visited > 20000) {
                    skipped.push({ relativePath: relative || '.', reason: '目录条目超过本次发现上限 20000；尚未完成全部发现' });
                    return;
                }
                if (entry.name.startsWith('.') || internal.has(entry.name.toLowerCase()))
                    continue;
                const name = relative ? relative + '/' + entry.name : entry.name;
                if (isOutputDirectoryPath(name, outputDir) || isDiscoveryIgnored(name, entry.isDirectory(), gitRules, readerRules))
                    continue;
                const info = await lstat(join(path, entry.name));
                if (info.isSymbolicLink())
                    continue;
                if (info.isDirectory()) {
                    await visit(name);
                    continue;
                }
                if (!info.isFile() || isSensitiveWorkspaceFile(name) || !extensions.has(extname(name).toLowerCase()) || sensitive.test(entry.name))
                    continue;
                if (files.length >= 5000 || info.size > 64 * 1024 * 1024) {
                    skipped.push({ relativePath: name, reason: files.length >= 5000 ? '超过本次 5000 份资料上限' : '文件超过自动索引的 64 MiB 上限' });
                    continue;
                }
                await workspaces.resolvePath(id, name, 'read');
                files.push(name);
            }
        }
        finally {
            if (gitFilter)
                gitRules.pop();
            if (readerFilter)
                readerRules.pop();
        }
    };
    await visit('');
    return { files, skipped };
}
