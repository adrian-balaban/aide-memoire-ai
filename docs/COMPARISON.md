# 💡 Inspiration and similar projects

[← README](../README.md)

## Same name, different plugins

This plugin was previously published as `total-recall`; it was renamed to `aide-memoire-ai` in 3.0.0. Install it by its full ID, `aide-memoire-ai@my-claude-plugins`, and do not install two plugins with the same name side by side.

## Versus general memory MCP servers

Other MCP servers also give an assistant persistent memory and work in any MCP client. What they store and how they search differs from this plugin:

- **[Knowledge Graph Memory](https://archestra.ai/mcp-catalog/modelcontextprotocol__servers__src__memory)** (the official reference server, `@modelcontextprotocol/server-memory`) keeps a local knowledge graph of entities and relations, searched with tools such as `search_nodes` and `read_graph`. It does not give you a folder of readable notes, and it has no hooks, so nothing is injected at session start or captured automatically.
- **[Basic Memory](https://docs.basicmemory.com/concepts/knowledge-format)** stores memory as plain Markdown files that [Obsidian can open](https://docs.basicmemory.com/raw/integrations/obsidian.md), builds a graph from `[[wiki-links]]`, and provides local and cloud search backends. It is the closest in spirit; this plugin adds a forgetting curve, hooks for injection and capture in Claude Code, and a git-synced team vault with a privacy filter.
- **[Mem0 and OpenMemory](https://www.cometapi.com/?p=25577)** is a memory layer that runs locally and shares context between clients such as Cursor, Claude Desktop and Windsurf; per that write-up it uses Qdrant for vector search. It is built around an LLM and a vector store, where this plugin works with plain files and TF-IDF and treats vectors as optional.

These descriptions come from the linked pages and a web search, not from running the tools, and they may be out of date. Check each project's own documentation before you choose.

## Versus a shared `MEMORY.md` in git

A plain file kept in a repository is the simplest team memory. This plugin adds search ranked by TF-IDF and a forgetting curve (optionally with local vectors), a privacy filter that runs before anything is pushed, and an author check on org memories. The trust model is the same: anyone with push access can edit the file or the org vault, and nothing is reviewed first. If you only need a handful of stable notes, the plain file costs nothing and has no moving parts.

## Ideas this plugin builds on

- **Hermann Ebbinghaus (1885)**: the forgetting curve behind retention scoring.
- **Reciprocal Rank Fusion** (Cormack, Clarke & Buettcher, 2009): the scale-free merge (k = 60) of lexical and vector rankings.
- **[Obsidian](https://obsidian.md/)**: knowledge as a folder of Markdown files with frontmatter.
- **Origin**: this plugin was written from scratch as `total-recall`; its basic design (Markdown memories, an MCP server, hooks at session start and before compaction, personal and org memories in a shared GitHub repository) and its first name were inspired by an internal plugin the author contributed to on a client project. No code, documentation, configuration or data from that project is part of it. Renamed to `aide-memoire-ai` in 3.0.0.
