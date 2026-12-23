#!/usr/bin/env bun
/**
 * Environment diagnostic script — reports missing configuration without exposing values.
 * 
 * Usage:
 *   bun run scripts/env-diagnostic.ts
 */

import 'dotenv/config';
import {
  ENV_SCHEMA,
  getEnvProfile,
  isSecretField,
  redactValue,
  validateEnv,
  type EnvIssue,
} from '../config/env';

const profile = getEnvProfile(process.env.NODE_ENV);
const result = validateEnv(process.env, profile);

const requiredKeys = ENV_SCHEMA.filter((field) => field.required(profile)).map((field) => field.key);
const optionalKeys = ENV_SCHEMA.filter((field) => !field.required(profile)).map((field) => field.key);

const issuesByKey = new Map<string, EnvIssue[]>();
for (const issue of result.issues) {
  const list = issuesByKey.get(issue.key) ?? [];
  list.push(issue);
  issuesByKey.set(issue.key, list);
}

function describeValue(key: string): string {
  const value = process.env[key];
  if (!value) return 'NOT SET';
  if (isSecretField(key)) return redactValue(value);
  return value.length > 30 ? `${value.substring(0, 30)}...` : value;
}

console.log('\n📋 Backend Environment Configuration Diagnostic\n');
console.log(`Profile: ${profile}`);
console.log('━'.repeat(60));
console.log('\nRequired Configuration:');

for (const key of requiredKeys) {
  const issues = issuesByKey.get(key) ?? [];
  if (issues.length > 0) {
    for (const issue of issues) {
      console.log(`  ❌ ${key}: ${issue.message}`);
      if (issue.guidance) console.log(`     ↳ ${issue.guidance}`);
    }
  } else {
    console.log(`  ✅ ${key}: ${describeValue(key)}`);
  }
}

console.log('\nOptional Configuration:');

for (const key of optionalKeys) {
  const issues = issuesByKey.get(key) ?? [];
  if (issues.length > 0) {
    for (const issue of issues) {
      console.log(`  ❌ ${key}: ${issue.message}`);
      if (issue.guidance) console.log(`     ↳ ${issue.guidance}`);
    }
  } else if (!process.env[key]) {
    console.log(`  ⚪ ${key}: NOT SET`);
  } else {
    console.log(`  ✅ ${key}: ${describeValue(key)}`);
  }
}

console.log('\n━'.repeat(60));

if (!result.valid) {
  console.log(`\n❌ Configuration invalid for profile "${profile}". Fix the fields above.\n`);
  process.exit(1);
} else {
  console.log(`\n✅ All required configuration present and valid for profile "${profile}".\n`);
  process.exit(0);
}
