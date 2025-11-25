#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import fs from "fs/promises";
import path from "path";
import { z } from "zod";
import { glob } from "glob";
import { createTwoFilesPatch } from "diff";

// ============================================================================
// Path Utilities - The UNC fix lives here
// ============================================================================

function normalizePath(p: string): string {
  // Handle UNC paths: \\server\share or //server/share
  if (p.startsWith("\\\\") || p.startsWith("//")) {
    return p.replace(/\\/g, "/").toLowerCase();
  }
  // Local paths: resolve and normalize
  return path.resolve(p).replace(/\\/g, "/").toLowerCase();
}

function isPathUnder(childPath: string, parentPath: string): boolean {
  const normalizedChild = normalizePath(childPath);
  const normalizedParent = normalizePath(parentPath);
  
  const parentPrefix = normalizedParent.endsWith("/") 
    ? normalizedParent 
    : normalizedParent + "/";
  
  return normalizedChild === normalizedParent || 
         normalizedChild.startsWith(parentPrefix);
}

// ============================================================================
// Argument Parsing - Handle multiple directory formats from mcpb
// ============================================================================

function parseDirectories(args: string[]): string[] {
  const dirs: string[] = [];
  
  for (const arg of args) {
    // Skip empty args
    if (!arg || !arg.trim()) continue;
    
    // Try JSON array format: ["dir1", "dir2"]
    if (arg.startsWith("[")) {
      try {
        const parsed = JSON.parse(arg);
        if (Array.isArray(parsed)) {
          dirs.push(...parsed.filter((d): d is string => typeof d === "string" && d.trim().length > 0));
          continue;
        }
      } catch {
        // Not JSON, try other formats
      }
    }
    
    // Comma-separated format: dir1,dir2
    if (arg.includes(",")) {
      dirs.push(...arg.split(",").map(d => d.trim()).filter(d => d.length > 0));
    } else if (arg.trim()) {
      // Single path
      dirs.push(arg.trim());
    }
  }
  
  return dirs;
}

// ============================================================================
// Server State
// ============================================================================

let allowedDirectories: string[] = [];

function validatePath(requestedPath: string): string {
  const resolved = requestedPath.startsWith("\\\\") || requestedPath.startsWith("//")
    ? requestedPath
    : path.resolve(requestedPath);
  
  const isAllowed = allowedDirectories.some(dir => isPathUnder(resolved, dir));
  
  if (!isAllowed) {
    throw new Error(
      `Access denied - path outside allowed directories: ${requestedPath} not in [${allowedDirectories.join(", ")}]`
    );
  }
  
  return resolved;
}

// ============================================================================
// Tool Implementations
// ============================================================================

async function readFile(filePath: string, head?: number, tail?: number): Promise<string> {
  const validated = validatePath(filePath);
  let content = await fs.readFile(validated, "utf-8");
  
  if (head !== undefined || tail !== undefined) {
    const lines = content.split("\n");
    if (head !== undefined) {
      content = lines.slice(0, head).join("\n");
    } else if (tail !== undefined) {
      content = lines.slice(-tail).join("\n");
    }
  }
  
  return content;
}

async function writeFile(filePath: string, content: string): Promise<string> {
  const validated = validatePath(filePath);
  await fs.writeFile(validated, content, "utf-8");
  return `Successfully wrote ${content.length} bytes to ${filePath}`;
}

async function editFile(
  filePath: string, 
  oldText: string, 
  newText: string, 
  dryRun: boolean = false
): Promise<string> {
  const validated = validatePath(filePath);
  const content = await fs.readFile(validated, "utf-8");
  
  const occurrences = content.split(oldText).length - 1;
  
  if (occurrences === 0) {
    throw new Error(`Text not found in file: "${oldText.substring(0, 80)}${oldText.length > 80 ? '...' : ''}"`);
  }
  if (occurrences > 1) {
    throw new Error(`Text appears ${occurrences} times - must be unique for safe replacement`);
  }
  
  const newContent = content.replace(oldText, newText);
  const diff = createTwoFilesPatch(filePath, filePath, content, newContent, "original", "modified");
  
  if (!dryRun) {
    await fs.writeFile(validated, newContent, "utf-8");
    return `Changes applied:\n\n${diff}`;
  }
  
  return `Dry run - no changes made:\n\n${diff}`;
}

async function listDirectory(dirPath: string): Promise<string> {
  const validated = validatePath(dirPath);
  const entries = await fs.readdir(validated, { withFileTypes: true });
  
  const lines = entries.map(entry => {
    const prefix = entry.isDirectory() ? "[DIR]" : "[FILE]";
    return `${prefix} ${entry.name}`;
  });
  
  return lines.join("\n") || "(empty directory)";
}

async function searchFiles(searchPath: string, pattern: string): Promise<string> {
  const validated = validatePath(searchPath);
  
  const globPattern = `**/*${pattern}*`;
  const matches = await glob(globPattern, {
    cwd: validated,
    nodir: false,
    absolute: true,
  });
  
  const validMatches = matches.filter(match => {
    try {
      validatePath(match);
      return true;
    } catch {
      return false;
    }
  });
  
  return validMatches.length > 0 
    ? validMatches.join("\n") 
    : `No files found matching "${pattern}"`;
}

async function getFileInfo(filePath: string): Promise<string> {
  const validated = validatePath(filePath);
  const stats = await fs.stat(validated);
  
  return JSON.stringify({
    path: validated,
    type: stats.isDirectory() ? "directory" : "file",
    size: stats.size,
    created: stats.birthtime.toISOString(),
    modified: stats.mtime.toISOString(),
    accessed: stats.atime.toISOString(),
    permissions: stats.mode.toString(8),
  }, null, 2);
}

// ============================================================================
// Server Setup
// ============================================================================

const server = new McpServer({
  name: "unc-filesystem-mcp",
  version: "1.0.1"
});

// read_file
server.registerTool(
  "read_file",
  {
    title: "Read File",
    description: `Read the contents of a file as text.

Args:
  - path (string): Path to the file (local or UNC)
  - head (number, optional): Return only first N lines
  - tail (number, optional): Return only last N lines

Returns:
  File contents as text. If head/tail specified, returns only those lines.

Examples:
  - Read entire file: { "path": "\\\\\\\\server\\\\share\\\\file.txt" }
  - First 50 lines: { "path": "/path/to/file.log", "head": 50 }
  - Last 20 lines: { "path": "C:\\\\logs\\\\app.log", "tail": 20 }`,
    inputSchema: {
      path: z.string().describe("Path to file"),
      head: z.number().int().positive().optional().describe("Return only first N lines"),
      tail: z.number().int().positive().optional().describe("Return only last N lines"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  },
  async ({ path: filePath, head, tail }) => {
    const result = await readFile(filePath, head, tail);
    return { content: [{ type: "text", text: result }] };
  }
);

// write_file
server.registerTool(
  "write_file",
  {
    title: "Write File",
    description: `Write content to a file, creating it if necessary or overwriting existing content.

Args:
  - path (string): Path to the file
  - content (string): Content to write

Returns:
  Confirmation message with bytes written.

Warning: This will overwrite existing files without prompting.`,
    inputSchema: {
      path: z.string().describe("Path to file"),
      content: z.string().describe("Content to write"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    }
  },
  async ({ path: filePath, content }) => {
    const result = await writeFile(filePath, content);
    return { content: [{ type: "text", text: result }] };
  }
);

// edit_file
server.registerTool(
  "edit_file",
  {
    title: "Edit File",
    description: `Replace a unique string in a file with new text. Returns a unified diff showing changes.

Args:
  - path (string): Path to the file
  - oldText (string): Text to find (must appear exactly once in file)
  - newText (string): Replacement text
  - dryRun (boolean, optional): If true, show diff without applying changes

Returns:
  Unified diff showing the changes. If dryRun=true, no changes are made.

Error cases:
  - oldText not found: Returns error with snippet of what was searched
  - oldText appears multiple times: Returns error with count (must be unique for safe replacement)`,
    inputSchema: {
      path: z.string().describe("Path to file"),
      oldText: z.string().describe("Text to find - must be unique in file"),
      newText: z.string().describe("Replacement text"),
      dryRun: z.boolean().optional().describe("Preview changes without applying"),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    }
  },
  async ({ path: filePath, oldText, newText, dryRun }) => {
    const result = await editFile(filePath, oldText, newText, dryRun ?? false);
    return { content: [{ type: "text", text: result }] };
  }
);

// list_directory
server.registerTool(
  "list_directory",
  {
    title: "List Directory",
    description: `List files and directories at a path.

Args:
  - path (string): Path to directory

Returns:
  List of entries with [FILE] or [DIR] prefix.`,
    inputSchema: {
      path: z.string().describe("Path to directory"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  },
  async ({ path: dirPath }) => {
    const result = await listDirectory(dirPath);
    return { content: [{ type: "text", text: result }] };
  }
);

// search_files
server.registerTool(
  "search_files",
  {
    title: "Search Files",
    description: `Search for files matching a pattern recursively.

Args:
  - path (string): Starting directory
  - pattern (string): Search pattern (matched as *pattern* glob)

Returns:
  List of absolute paths to matching files, one per line.`,
    inputSchema: {
      path: z.string().describe("Starting directory"),
      pattern: z.string().describe("Search pattern"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  },
  async ({ path: searchPath, pattern }) => {
    const result = await searchFiles(searchPath, pattern);
    return { content: [{ type: "text", text: result }] };
  }
);

// get_file_info
server.registerTool(
  "get_file_info",
  {
    title: "Get File Info",
    description: `Get metadata about a file or directory.

Args:
  - path (string): Path to file or directory

Returns:
  JSON object with: path, type, size, created, modified, accessed, permissions.`,
    inputSchema: {
      path: z.string().describe("Path to file or directory"),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  },
  async ({ path: filePath }) => {
    const result = await getFileInfo(filePath);
    return { content: [{ type: "text", text: result }] };
  }
);

// list_allowed_directories
server.registerTool(
  "list_allowed_directories",
  {
    title: "List Allowed Directories",
    description: `List the directories this server is configured to access.

Returns:
  List of allowed directory paths.`,
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
  },
  async () => {
    const result = `Allowed directories:\n${allowedDirectories.join("\n")}`;
    return { content: [{ type: "text", text: result }] };
  }
);

// ============================================================================
// Startup
// ============================================================================

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  console.error(`[unc-filesystem-mcp] Raw args: ${JSON.stringify(args)}`);
  
  allowedDirectories = parseDirectories(args);
  console.error(`[unc-filesystem-mcp] Configured directories (${allowedDirectories.length}):`);
  allowedDirectories.forEach((d, i) => console.error(`  [${i}] ${d}`));
  
  if (allowedDirectories.length === 0) {
    console.error("Error: No directories configured");
    console.error("Usage: unc-filesystem-mcp <dir1> [dir2] ...");
    process.exit(1);
  }
  
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error: unknown) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
