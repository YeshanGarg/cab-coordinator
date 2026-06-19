#!/bin/bash
# Complete demo validation and readiness check

set -e

echo "🎬 Adaptive CAB — Submission Readiness Check"
echo ""

# Step 1: Code quality
echo "1️⃣  Linting..."
npm run lint > /dev/null 2>&1 && echo "   ✅ Lint passed" || (echo "   ❌ Lint failed"; exit 1)

# Step 2: Tests
echo "2️⃣  Running unit tests..."
npm run test:unit > /dev/null 2>&1 && echo "   ✅ Tests passed" || (echo "   ❌ Tests failed"; exit 1)

# Step 3: Build
echo "3️⃣  Building production bundle..."
npm run build > /dev/null 2>&1 && echo "   ✅ Build passed" || (echo "   ❌ Build failed"; exit 1)

echo ""
echo "✨ All checks passed! App is ready for demo."
echo ""
echo "📝 Next steps:"
echo "  1. Configure .env.local with Band credentials (if using primary mode)"
echo "  2. Run 'npm run dev:fresh' to start the app"
echo "  3. Navigate to http://localhost:3000"
echo "  4. Click 'Load Demo Scenario' and submit"
echo "  5. Record the 2-minute walkthrough showing:"
echo "     - Risk Level, Verdict, Human Gate, Collaboration Layer"
echo "     - Message timeline with agent handoffs"
