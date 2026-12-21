// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
// Ambient declarations for optional native dependencies that ship no types.
// These are lazy-imported and treated as `any` (see vectorStore.ts); the build
// externalizes them, so they may be absent at runtime and degrade gracefully.
declare module 'better-sqlite3';
