const dayMs = 86_400_000
const shanghai = 8 * 3_600_000
const localDate = ms => new Date(ms + shanghai).toISOString().slice(0, 10)
const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

// Only fixed categories enter shared reports. Never copy an entity ID, a
// command, a member's preference or a patrol message into the report tables.
const deviceTypes = new Map([
    ['light', '照明'], ['fan', '风扇'], ['climate', '空调'], ['humidifier', '湿度调节'],
    ['household_philips_water', '饮水机'], ['vacuum', '扫地机器人'], ['cover', '窗帘'],
    ['switch', '开关'], ['media_player', '影音设备'],
])

// The source logs retain only 500 actions and 200 patrol events. Count on
// insertion, in the source transaction, including bursts between two ticks.
function installCounters(db) {
    const sources = [
        {
            table: 'action_audit_log',
            eligible: r => `${r}.domain IN (${[...deviceTypes.keys()].map(key => "'" + key + "'").join(',')})
                AND ${r}.outcome_status IN ('updated','failed','submitted','unconfirmed')`,
            metric: r => `CASE WHEN ${r}.outcome_status='updated' THEN ${r}.domain
                WHEN ${r}.outcome_status='failed' THEN 'failed' ELSE 'unconfirmed' END`,
        },
        {
            table: 'patrol_events',
            eligible: r => `${r}.kind='patrol' AND ${r}.source='ha-daemon'`,
            metric: () => "'alert'",
        },
    ]
    db.exec('SAVEPOINT install_reports')
    try {
        db.exec(`
            CREATE TABLE IF NOT EXISTS household_report_counts (
                day TEXT NOT NULL, metric TEXT NOT NULL, count INTEGER NOT NULL,
                PRIMARY KEY(day, metric)
            );
            CREATE TABLE IF NOT EXISTS household_report_snapshot (
                id INTEGER PRIMARY KEY CHECK(id=1), captured_at INTEGER NOT NULL,
                total INTEGER NOT NULL, readable INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS household_reports (
                kind TEXT NOT NULL, end_day TEXT NOT NULL, content TEXT NOT NULL,
                updated_at TEXT NOT NULL, PRIMARY KEY(kind, end_day)
            );
        `)
        for (const { table, eligible, metric } of sources) {
            const name = 'report_count_' + table
            if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name)) continue
            // Backfill once from whatever still exists at upgrade time.
            db.exec(`
                INSERT OR IGNORE INTO household_report_counts
                    SELECT date(src.created_at, '+8 hours'), ${metric('src')}, count(*)
                    FROM ${table} AS src WHERE ${eligible('src')} GROUP BY 1,2;
                CREATE TRIGGER ${name} AFTER INSERT ON ${table}
                    WHEN date(NEW.created_at, '+8 hours') IS NOT NULL AND ${eligible('NEW')}
                    BEGIN
                        INSERT INTO household_report_counts VALUES(date(NEW.created_at, '+8 hours'), ${metric('NEW')}, 1)
                        ON CONFLICT(day,metric) DO UPDATE SET count=count+1;
                    END;
            `)
        }
        db.exec('RELEASE install_reports')
    } catch (error) {
        db.exec('ROLLBACK TO install_reports; RELEASE install_reports')
        throw error
    }
}

function usage(rows) {
    const byType = new Map()
    const days = new Map()
    let alerts = 0, failed = 0, unconfirmed = 0, total = 0
    for (const { metric, count, day } of rows) {
        if (metric === 'alert') alerts += count
        else if (metric === 'failed') failed += count
        else if (metric === 'unconfirmed') unconfirmed += count
        else if (deviceTypes.has(metric)) {
            total += count
            byType.set(metric, (byType.get(metric) || 0) + count)
            days.set(day, (days.get(day) || 0) + count)
        }
    }
    const top = [...byType].sort((a, b) => b[1] - a[1]).slice(0, 3)
    const lines = []
    if (top.length) lines.push(top.map(([key, count]) => deviceTypes.get(key) + ' ' + count + ' 次').join('、') + '。')
    if (failed || unconfirmed) lines.push(`另有 ${failed} 次操作失败，${unconfirmed} 次未核实结果，均未计入已确认操作。`)
    lines.push(alerts ? `后台巡检记录了 ${alerts} 条设备告警，详情见「巡检与主动提醒」。` : '未查到后台设备告警记录。')
    return { days, total, lines }
}

function status(snapshot, ms) {
    if (!snapshot || !snapshot.total || snapshot.captured_at > ms) return '暂无设备状态，请刷新全屋设备。'
    const stamp = new Date(snapshot.captured_at + shanghai).toISOString()
    if (ms - snapshot.captured_at >= 30 * 60_000 || localDate(ms) !== stamp.slice(0, 10)) {
        return `最近一次设备快照为 ${stamp.slice(0, 10)} ${stamp.slice(11, 16)}，已过期，请刷新全屋设备。`
    }
    return `${stamp.slice(11, 16)} 查看了 ${snapshot.total} 台设备，${snapshot.readable} 台有可读状态，${snapshot.total - snapshot.readable} 台暂无可读状态。`
}

export function createHouseholdReports(db, {
    now = () => new Date(), daemonConfigured = Boolean(process.env.HOUSEHOLD_HA_DAEMON_TOKEN?.trim()),
} = {}) {
    installCounters(db)
    const totals = db.prepare('SELECT * FROM household_report_counts WHERE day BETWEEN ? AND ? ORDER BY day,metric')
    const getSnapshot = db.prepare('SELECT * FROM household_report_snapshot WHERE id=1')
    const setSnapshot = db.prepare(`INSERT INTO household_report_snapshot VALUES(1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET captured_at=excluded.captured_at,total=excluded.total,readable=excluded.readable
        WHERE excluded.captured_at>captured_at`)
    const getReport = db.prepare('SELECT content,updated_at FROM household_reports WHERE kind=? AND end_day=?')
    const saveReport = db.prepare('INSERT OR REPLACE INTO household_reports VALUES(?,?,?,?)')
    const pruneCounts = db.prepare('DELETE FROM household_report_counts WHERE day<?')
    const pruneReports = db.prepare('DELETE FROM household_reports WHERE end_day<?')
    const pruneSnapshot = db.prepare('DELETE FROM household_report_snapshot WHERE captured_at<?')
    let lastDay

    function publish(kind, endDay, data, timestamp) {
        const content = JSON.stringify(data)
        const previous = getReport.get(kind, endDay)
        if (previous?.content === content) return { ...data, updatedAt: previous.updated_at }
        saveReport.run(kind, endDay, content, timestamp)
        return { ...data, updatedAt: timestamp }
    }

    function tick(snapshot = null) {
        const ms = now().getTime()
        const timestamp = new Date(ms).toISOString()
        const today = localDate(ms)
        const dow = new Date(ms + shanghai).getUTCDay() || 7
        const weekEnd = localDate(ms - dow * dayMs)
        const weekStart = localDate(ms - (dow + 6) * dayMs)
        if (today !== lastDay) {
            const cutoff = localDate(ms - 27 * dayMs)
            pruneCounts.run(cutoff)
            pruneReports.run(cutoff)
            pruneSnapshot.run(ms - 28 * dayMs)
            lastDay = today
        }
        const captured = Date.parse(snapshot?.updatedAt)
        if (Array.isArray(snapshot?.devices) && captured >= ms - 28 * dayMs && captured <= ms) {
            const readable = snapshot.devices.filter(device => device.entities?.some(entity =>
                entity.state && !['unknown', 'unavailable'].includes(entity.state))).length
            setSnapshot.run(captured, snapshot.devices.length, readable)
        }

        const day = usage(totals.all(today, today))
        day.lines.unshift(day.total ? `今日有 ${day.total} 次看板操作已回读确认。` : '今日尚无已回读确认的看板操作。')
        if (!daemonConfigured) day.lines.push('后台巡检未配置，设备状态依赖看板刷新。')
        const daily = publish('daily', today, {
            period: today, title: '今日家庭简报', summary: status(getSnapshot.get(), ms), lines: day.lines,
        }, timestamp)

        const week = usage(totals.all(weekStart, weekEnd))
        const [peak, second] = [...week.days].sort((a, b) => b[1] - a[1])
        if (peak && peak[1] !== second?.[1]) {
            week.lines.push(`周内操作最多的一天是${weekday[new Date(peak[0]).getUTCDay()]}，当天确认 ${peak[1]} 次。`)
        }
        week.lines.push('仅统计看板留存的设备操作与巡检记录，未记录的使用情况无法推算。')
        const weekly = publish('weekly', weekEnd, {
            period: weekStart + ' 至 ' + weekEnd, title: '上周设备使用报告',
            summary: week.total ? `上周有 ${week.days.size} 天使用看板控制设备，回读确认 ${week.total} 次。` : '上周没有可统计的已确认操作。',
            lines: week.lines,
        }, timestamp)
        return { daily, weekly }
    }
    return { tick, list: () => tick() }
}
