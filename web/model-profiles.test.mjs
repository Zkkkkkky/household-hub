import assert from 'node:assert/strict'
import test from 'node:test'
import { buildModel } from './agent.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { createModelProfiles, modelSuggestions, profileEdits, savedProfile, validModelId } from './model-profiles.mjs'
import { createResidentButler } from './resident-butler.mjs'

const alternate = {
    api: 'openai-responses', model: 'gpt-5.4-mini', baseUrl: 'https://mock-model.invalid/v1', apiKey: 'fake-responses-key',
}

test('only complete server profiles can be selected and their credentials never enter metadata', () => {
    const env = {
        HOUSEHOLD_AGENT_PROVIDER: 'gemini', HOUSEHOLD_AGENT_API_KEY: 'fake-main-key',
        ...profileEdits('openai-responses', alternate),
        ...profileEdits('openai', { ...alternate, apiKey: '' }),
        ...profileEdits('custom', { ...alternate, baseUrl: 'http://external.invalid' }),
    }
    const profiles = createModelProfiles(env)
    assert.equal(profiles.resolve().provider, 'google')
    assert.equal(profiles.resolve().apiKey, 'fake-main-key')
    assert.equal(profiles.metadata.agentDefault.provider, 'google')
    assert.doesNotMatch(JSON.stringify(profiles.metadata), /fake-|mock-model|baseUrl|apiKey|external.invalid/)
    for (const provider of ['openai', 'custom', 'constructor', '__proto__', 'not-a-provider']) {
        assert.throws(() => profiles.select({ provider, model: 'demo' }), { status: 403 })
    }
    const selected = profiles.select({ provider: 'openai-responses', model: 'org/model@v2:9' })
    assert.deepEqual(profiles.resolve(selected), { ...alternate, ...selected })
    assert.equal(profiles.resolve().provider, 'google')
    assert.equal(savedProfile(env, 'openai').apiKey, '')
    assert.equal(savedProfile(env, 'custom'), null)
    assert.equal(savedProfile(env, 'constructor'), null)
    assert.equal(profiles.select({ provider: '', model: '' }), null)
    for (const id of ['a//b', 'a/./b', 'a/../b', 'x%2Fy', 'bad id', '/a', 'a#b', 'a?token=foo', 'x'.repeat(161)]) {
        assert.equal(validModelId(id), false)
    }
    for (const row of profiles.metadata.agentChoices) assert.ok(modelSuggestions(row.id).every(validModelId))
})

test('OpenAI reasoning parameters follow the selected model across both protocols', () => {
    for (const provider of ['openai', 'openai-responses']) {
        const api = provider === 'openai' ? 'openai-completions' : 'openai-responses'
        const build = model => buildModel({ ...alternate, api, provider, model }, { thinking: true })
        assert.equal(build('gpt-4.1-mini').reasoning, false)
        assert.equal(build('gpt-4.1-mini-2025-04-14').reasoning, false)
        assert.equal(build('gpt-5-mini').thinkingLevelMap.off, null)
        assert.equal(build('gpt-5.4-mini').reasoning, true)
        assert.equal(build('gpt-5.4-mini').api, api)
        assert.equal(build('gpt-5.4-mini').baseUrl, alternate.baseUrl)
        for (const model of ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol']) {
            assert.ok(modelSuggestions(provider).includes(model))
            const normal = buildModel({ ...alternate, api, provider, model })
            assert.equal(normal.reasoning, true)
            assert.equal(normal.thinkingLevelMap.off, 'low')
        }
    }
})

test('Responses replays only ordinary history before the current grant and processes a real tool output', async t => {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const butler = createResidentButler({ memoryStore: store })
    const config = { ...alternate, provider: 'openai-responses', model: 'gpt-4.1-mini' }
    const requests = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, alternate.baseUrl + '/responses')
        const request = JSON.parse(options.body)
        requests.push(request)
        const output = request.input.findLast(item => item.type === 'function_call_output')
        const answer = output ? JSON.parse(output.output).result + ' 本' : '我无法计算。'
        const item = requests.length === 2
            ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', status: 'completed',
                name: 'calculate', arguments: '{"expression":"18+12"}' }
            : { type: 'message', role: 'assistant', id: 'msg_1', status: 'completed',
                content: [{ type: 'output_text', text: answer }] }
        const events = [
            { type: 'response.output_item.done', output_index: 0, item },
            { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } },
        ]
        return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } })
    })
    await butler.send({ message: '书架上有18本书。', modelConfig: config, thinking: true })
    assert.equal(requests[0].reasoning, undefined)
    const result = await butler.send({ message: '再放12本，一共几本？', modelConfig: { ...config, model: 'gpt-6.3-astra' } })
    assert.equal(requests[1].model, 'gpt-6.3-astra')
    assert.equal(requests[1].reasoning.effort, 'low')
    assert.equal(result.answer, '30 本')
    assert.deepEqual(result.tools, ['calculate'])
    assert.match(JSON.stringify(requests[1].input), /我无法计算.*历史对话结束.*再放12本/)
    assert.equal(requests[1].tools.find(tool => tool.name === 'calculate').strict, false)
})
