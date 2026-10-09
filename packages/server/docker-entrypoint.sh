#!/bin/sh
set -e

echo "Running Prisma migrations..."
npx prisma migrate deploy

echo "Seeding beats..."
npx ts-node --transpile-only prisma/seed.ts || true

echo "Starting server..."
exec node dist/main.js
