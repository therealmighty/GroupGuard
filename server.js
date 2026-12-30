const http = require('http')
const fs = require('fs')
const path = require('path')

const PORT = process.env.PORT || 3000
const MINUTE = 60000

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'))
const watchlist = new Map(require('./watchlist.json').groups.map(g => [g.id, g.reason]))
const cache = new Map()
let recent = []

async function get(url, options) {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) })
    if (!res.ok) throw new Error(new URL(url).hostname + ' returned ' + res.status)
    return res.json()
}

const safe = promise => promise.catch(err => {
    console.error(err.message)
    return null
})

async function rotector(id) {
    const res = await get(`https://roscoe.rotector.com/v1/lookup/roblox/user/${id}`)
    if (!res.success || typeof res.data?.flagType !== 'number') throw new Error('Unexpected Rotector reply')

    const { flagType, confidence, reasons } = res.data
    const labels = ['Not flagged', 'Flagged, not yet confirmed', 'Confirmed by Rotector']

    return {
        flag: flagType,
        label: labels[flagType] || `Status code ${flagType}, check Rotector for its meaning`,
        confidence: confidence ?? null,
        reasons: Object.entries(reasons || {}).map(([type, info]) => info?.message ? `${type}: ${info.message}` : type)
    }
}

async function lookup(username) {
    const found = await get('https://users.roblox.com/v1/usernames/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
    })

    if (!found.data.length) return null
    const id = found.data[0].id

    const [user, names, groups, badges, friends, followers, thumb, flags] = await Promise.all([
        get(`https://users.roblox.com/v1/users/${id}`),
        safe(get(`https://users.roblox.com/v1/users/${id}/username-history?limit=50&sortOrder=Desc`)),
        safe(get(`https://groups.roblox.com/v2/users/${id}/groups/roles`)),
        safe(get(`https://badges.roblox.com/v1/users/${id}/badges?limit=100&sortOrder=Desc`)),
        safe(get(`https://friends.roblox.com/v1/users/${id}/friends/count`)),
        safe(get(`https://friends.roblox.com/v1/users/${id}/followers/count`)),
        safe(get(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${id}&size=150x150&format=Png`)),
        safe(rotector(id))
    ])

    const groupList = groups && groups.data.map(({ group, role }) => ({ id: group.id, name: group.name, role: role.name }))

    return {
        id,
        name: user.name,
        displayName: user.displayName,
        description: user.description,
        created: user.created,
        banned: user.isBanned,
        avatar: thumb?.data[0]?.imageUrl || null,
        friends: friends?.count ?? null,
        followers: followers?.count ?? null,
        pastNames: names && names.data.map(n => n.name),
        groups: groupList,
        badges: badges && { count: badges.data.length, more: !!badges.nextPageCursor },
        matches: groupList && groupList.filter(g => watchlist.has(g.id)).map(g => ({ ...g, reason: watchlist.get(g.id) })),
        rotector: flags
    }
}

function check(username) {
    const key = username.toLowerCase()
    const saved = cache.get(key)
    if (saved && Date.now() - saved.time < 5 * MINUTE) return saved.result

    const result = lookup(username)
    cache.set(key, { result, time: Date.now() })
    if (cache.size > 500) cache.delete(cache.keys().next().value)

    result.then(data => {
        if (!data || [data.groups, data.rotector, data.pastNames, data.badges].includes(null)) cache.delete(key)
    }, () => cache.delete(key))

    return result
}

function limited() {
    const now = Date.now()
    recent = recent.filter(t => now - t < MINUTE)
    if (recent.length >= 20) return true
    recent.push(now)
    return false
}

function json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
}

http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')

    if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end(page)
    }

    if (url.pathname !== '/api/check') return json(res, 404, { error: 'Not found' })

    const username = (url.searchParams.get('username') || '').trim()
    if (!/^\w{3,20}$/.test(username)) return json(res, 400, { error: 'Enter a valid Roblox username.' })
    if (limited()) return json(res, 429, { error: 'Too many checks. Wait a minute.' })

    try {
        const data = await check(username)
        if (!data) return json(res, 404, { error: 'No user with that name.' })
        json(res, 200, data)
    } catch (err) {
        console.error(err.message)
        json(res, 502, { error: 'Roblox did not respond. Try again shortly.' })
    }
}).listen(PORT, '127.0.0.1', () => console.log('Running on http://localhost:' + PORT))
