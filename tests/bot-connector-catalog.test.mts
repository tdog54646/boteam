import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import {
  connectorApps, connectorCategories, curatedComposioApps, searchableComposioApps, matchMcpApp,
  mcpAppHost, mcpAppTag, mcpAppUrl
} from '../shared/bot-connector-catalog.mts'

function app(key: string) {
  const preset = connectorApps.find(item => item.key === key)
  assert.ok(preset?.route === 'mcp')
  return preset
}

test('the Add apps grid follows the catalog order and every direct app has a bundled mark', () => {
  assert.deepEqual(connectorApps.map(item => item.key), [
    'github', 'vercel', 'cloudflare', 'supabase', 'neon', 'netlify', 'gitlab', 'context7',
    'slack', 'sentry', 'datadog', 'posthog', 'linear', 'atlassian', 'notion', 'clickup',
    'airtable', 'todoist', 'zapier', 'google', 'granola', 'stripe', 'intercom'
  ])
  assert.deepEqual(Object.keys(connectorCategories), ['all', 'coding', 'chat', 'monitoring', 'docs', 'mail', 'sales', 'composio', 'custom'])
  for (const entry of connectorApps) {
    assert.ok(existsSync(new URL(`../src/connector-brands/${entry.brand}.svg`, import.meta.url)), entry.name)
    assert.ok(entry.description[0] && entry.description[1])
  }
  const tools = connectorApps.filter(entry => entry.route === 'mcp')
  assert.equal(tools.length, 19)
  assert.deepEqual(tools.filter(entry => entry.signIn === 'none').map(entry => entry.key), ['context7'])
})

test('MCP presets retain the site in a saved connection and identify named apps', () => {
  const dd = app('datadog')
  assert.equal(mcpAppUrl(dd), 'https://mcp.datadoghq.com/v1/mcp')
  assert.equal(dd.variable!.choices!.length, 7)
  const alternate = mcpAppUrl(dd, 'us5.datadoghq.com')
  assert.equal(mcpAppTag(dd, alternate), 'US5')
  assert.equal(mcpAppTag(dd, mcpAppUrl(dd)), null)
  assert.equal(mcpAppTag(dd, alternate + '/other'), null)
  assert.equal(mcpAppUrl(app('intercom'), 'eu.intercom.com'), 'https://mcp.eu.intercom.com/mcp')
  assert.equal(mcpAppTag(app('gitlab'), 'https://team.example:8080/api/v4/mcp'), 'team.example:8080')
  assert.equal(matchMcpApp({name:'datadog', url:alternate}), dd)
  assert.equal(matchMcpApp({name:'my-app', url:alternate}), null)
  const local = {name:'datadog', command:'node'}
  assert.equal(matchMcpApp(local), null)
})

test('self-managed GitLab accepts bare hosts and pasted URLs and validates the authority', () => {
  assert.equal(mcpAppHost(' '), '')
  assert.equal(mcpAppHost('team.example:8080/gitlab'), 'team.example:8080')
  assert.equal(mcpAppHost('http://team.example:80/path?query'), 'team.example:80')
  assert.equal(mcpAppHost('https://user@team.example'), null)
  assert.equal(mcpAppHost('team.example:0'), null)
  assert.equal(mcpAppHost('file:///tmp/gitlab'), null)
})

test('the curated Composio section excludes services already offered directly', () => {
  assert.equal(searchableComposioApps.length, 24)
  assert.ok(searchableComposioApps.some(app=>app.slug==='notion'))
  const slugs = curatedComposioApps.map(entry => entry.slug)
  assert.deepEqual(slugs.slice(0, 6), ['outlook', 'microsoft_teams', 'hubspot', 'salesforce', 'asana', 'zendesk'])
  for (const entry of connectorApps) for (const slug of entry.composio || []) assert.ok(!slugs.includes(slug))
})
