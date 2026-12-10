import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const [prefix, mode] = process.argv.slice(2)
const requireFromRuntime = createRequire(join(resolve(prefix), 'package.json'))
const load = (name) => import(pathToFileURL(requireFromRuntime.resolve(name)).href)
const serverName = 'household'
const toolName = 'read_bedroom_dehumidifier'
const entityPrefix = process.env.HOUSEHOLD_DEHUMIDIFIER_ENTITY_PREFIX ?? ''
const ha = 'http://127.0.0.1:8123'

async function readState(entityId) {
  const accessToken = process.env.HOUSEHOLD_HA_TOKEN
  if (!accessToken) throw new Error('Home Assistant authorization is required')
  const response = await fetch(`${ha}/api/states/${entityId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error(`Home Assistant returned HTTP ${response.status} for ${entityId}`)
  return response.json()
}

async function serveSkill() {
  const [{ McpServer }, { StdioServerTransport }] = await Promise.all([
    load('@modelcontextprotocol/sdk/server/mcp.js'),
    load('@modelcontextprotocol/sdk/server/stdio.js'),
  ])
  const server = new McpServer({ name: serverName, version: '1.0.0' })
  server.registerTool(toolName, {
    description: '读取主卧米家除湿机在 Home Assistant 中的开关、湿度和温度。',
  }, async () => {
    try {
      if (!/^[a-z0-9_]+$/.test(entityPrefix)) {
        throw new Error('Set HOUSEHOLD_DEHUMIDIFIER_ENTITY_PREFIX to the Home Assistant entity prefix')
      }
      const [device, temperature] = await Promise.all([
        readState(`humidifier.${entityPrefix}`),
        readState(`sensor.${entityPrefix}_temperature_p_3_2`),
      ])
      const { current_humidity, humidity, mode, action } = device.attributes
      const report = {
        read_at: new Date().toISOString(),
        power: device.state,
        current_humidity_percent: current_humidity ?? null,
        target_humidity_percent: humidity ?? null,
        mode: mode ?? null,
        action: action ?? null,
        temperature: temperature.state,
        temperature_unit: temperature.attributes.unit_of_measurement ?? null,
      }
      return { content: [{ type: 'text', text: JSON.stringify(report) }] }
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] }
    }
  })
  await server.connect(new StdioServerTransport())
}

async function runTool() {
  const [{ Context }, { default: SystemPrompt }, { default: ToolRuntime }, mcpClient] =
    await Promise.all([
      load('@deepseek-ai/cordis'),
      load('@deepseek-ai/dsh-system-prompt'),
      load('@deepseek-ai/dsh-tools'),
      load('@deepseek-ai/dsh-mcp-client'),
    ])
  const root = new Context()
  try {
    await root.plugin(SystemPrompt)
    await root.plugin(ToolRuntime)
    await root.plugin(mcpClient, {
      serverName,
      transport: 'stdio',
      command: process.execPath,
      args: [process.argv[1], prefix, '--serve'],
      env: {
        HOUSEHOLD_HA_TOKEN: process.env.HOUSEHOLD_HA_TOKEN ?? '',
        HOUSEHOLD_DEHUMIDIFIER_ENTITY_PREFIX: entityPrefix,
      },
      failOnStartupError: true,
      reconnect: { enabled: false },
    })
    const name = `mcp__${serverName}__${toolName}`
    if (!root.tools.schemas().some((tool) => tool.name === name)) {
      throw new Error(`Missing DSH tool ${name}`)
    }
    if (mode === '--register-only') {
      console.log(`Registered ${name}`)
      return
    }
    const result = await root.tools.execute({
      callId: 'read-bedroom-dehumidifier',
      name,
      arguments: {},
      signal: AbortSignal.timeout(10000),
    })
    const content = result.content[0]?.text
    if (result.isError || !content) throw new Error(content ?? `No result from ${name}`)
    console.log(JSON.stringify({ tool: name, device: JSON.parse(content) }))
  } finally {
    await root.fiber.dispose()
  }
}

if (mode === '--serve') {
  await serveSkill()
} else {
  await runTool()
}
