#!/bin/sh
# The `cotta` CLI of this checkout's dev daemon (npm run dev in apps/daemon, database in apps/daemon/data), for
# `npm run dev` in apps/desktop. An installed Desktop uses ~/.cotta/current/bin/cotta instead.
cd "$(dirname "$0")/../../daemon" && COTTA_DB_PATH=data/cotta.sqlite exec npx tsx --tsconfig tsconfig.dev.json src/cli.ts "$@"
