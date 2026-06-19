#!/bin/bash
# Start Next.js dev server after cleaning up any orphaned process

set -e

PORT=3000
TIMEOUT=5

echo "🔍 Checking for existing Next.js dev process on port $PORT..."

# Find and kill any existing next dev process
if lsof -Pi :$PORT -sTCP:LISTEN -t >/dev/null 2>&1; then
    echo "⚠️  Found existing process on port $PORT. Terminating..."
    PID=$(lsof -Pi :$PORT -sTCP:LISTEN -t | head -n1)
    kill $PID || true
    sleep 1
fi

# Double-check
if lsof -Pi :$PORT -sTCP:LISTEN -t >/dev/null 2>&1; then
    echo "❌ Failed to free port $PORT. Please manually kill and try again."
    exit 1
fi

echo "✅ Port $PORT is clear. Starting dev server..."
echo ""

npm run dev
