#!/bin/bash
set -e

echo "Building unc-filesystem-mcp..."

# TypeScript compile
npm run build

# Create mcpb bundle
npx @anthropic-ai/mcpb@1.0.0 pack

echo ""
echo "✓ Build complete: unc-filesystem-mcp.mcpb"
echo ""
echo "To install: double-click the .mcpb file on Windows"
