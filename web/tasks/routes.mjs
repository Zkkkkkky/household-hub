import { requireSession } from '../auth/sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { body, send } from '../network/http.mjs'

// Both dashboard requests and suggestions create schedules through the same
// account and device checks. Keep the scheduler independent of HTTP sessions.
export function createScheduleRoutes({ memoryStore, scheduler, personalTasks, commandScope,
    memberContext, verifyMember, checkAccountStamp }) {
    const { accounts, commands } = memoryStore

    function createMemberSchedule(session, input, now) {
        requireSession(session)
        if (input.taskType === 'action_confirm') {
            const actions = input.payload?.actions
            if (!session.owner || !Array.isArray(actions) || actions.length !== 1 || actions[0]?.via !== 'dashboard') {
                throw new HomeAssistantError('请从已核对的设备建议中创建定时控制。', 400)
            }
        }
        const grant = ['agent', 'reminder'].includes(input.taskType) ? personalTasks.grantFor(session) : null
        const schedule = scheduler.createSchedule({ ...input, grant }, now)
        if (schedule.taskType === 'action_confirm') commands.saveSchedule(commandScope(session), schedule)
        return schedule
    }

    function visibleSchedules(session) {
        const owner = personalTasks.privateSite(session.site) ? accounts.resolve(session)?.owner : null
        return memoryStore.listSchedules(200, owner || null).flatMap(task => {
            const access = commands.scheduleState(commandScope(session), task)
            if (access === 'other') return []
            if (access === 'unbound') return [{ id: task.id, title: '旧定时控制 · 需重新创建', taskType: task.taskType,
                enabled: false, rebindRequired: true, lastError: '原有任务缺少可验证的创建人，已停止下发。请从本人的管家建议重新建立，旧任务可由家庭管理员删除。' }]
            return [{ ...task, personal: Boolean(memoryStore.tasks.ownerOf(task.id)) }]
        }).slice(0, 100)
    }

    function scheduleView(session) {
        requireSession(session)
        const grant = personalTasks.privateSite(session.site) && accounts.resolve(session) ? personalTasks.grantFor(session) : null
        return { schedules: visibleSchedules(session), scheduler: scheduler.status(grant?.owner || null),
            sessionStamp: session.sessionStamp, ...(grant && { tasks: personalTasks.view(grant, session.site) }) }
    }

    async function handleScheduleCreate(request, response, session) {
        const stamp = session.sessionStamp
        const input = await body(request)
        try {
            if (!session.owner) await memberContext(session)
            if (input?.taskType === 'action_confirm') await verifyMember(session)
            checkAccountStamp(session, input?.sessionStamp ?? stamp)
            if (input?.taskType === 'agent' && input.sessionStamp !== stamp) return send(response, 409, { error: '请刷新并核对任务账号。' })
            const schedule = createMemberSchedule(session, {
                title: input?.title,
                taskType: input?.taskType || 'reminder',
                scheduleKind: input?.scheduleKind,
                scheduleExpr: input?.scheduleExpr,
                delayMinutes: input?.delayMinutes,
                timezone: input?.timezone,
                payload: input?.payload ?? { message: input?.message || input?.title, webSearch: input?.webSearch },
            })
            return send(response, 200, { ok: true, schedule, ...scheduleView(session) })
        } catch (error) {
            return send(response, 400, { error: error.message || '创建定时任务失败。' })
        }
    }

    async function handleScheduleAction(request, response, session) {
        const stamp = session.sessionStamp
        const input = await body(request)
        const id = Number(input?.id)
        const action = input?.action
        const task = memoryStore.getSchedule(id)
        requireSession(session)
        const owner = task && memoryStore.tasks.ownerOf(id)
        const grant = owner && personalTasks.grantFor(session)
        if (owner && (grant.owner !== owner || input.sessionStamp !== stamp)) {
            return send(response, 403, { error: '请用原账号管理此任务。' })
        }
        if (task?.taskType === 'action_confirm') {
            const identity = await verifyMember(session)
            const access = commands.scheduleState(commandScope(session), task)
            if (access !== 'own' && !(access === 'unbound' && identity.isAdmin && action === 'delete')) {
                return send(response, 403, { error: '请由原成员在原入口管理此定时操作。' })
            }
        }
        try {
            checkAccountStamp(session, stamp)
            if (action === 'enable') scheduler.toggleSchedule(id, true, new Date(), grant)
            else if (action === 'disable') scheduler.toggleSchedule(id, false, new Date(), grant)
            else if (action === 'delete') scheduler.deleteSchedule(id)
            else if (action === 'run_now') await scheduler.runNow(id)
            else return send(response, 400, { error: '不支持的定时任务操作。' })
            checkAccountStamp(session, stamp)
            return send(response, 200, { ok: true, ...scheduleView(session) })
        } catch (error) {
            return send(response, 400, { error: error.message || '定时任务操作失败。' })
        }
    }

    return { createMemberSchedule, scheduleView, handleScheduleCreate, handleScheduleAction }
}
