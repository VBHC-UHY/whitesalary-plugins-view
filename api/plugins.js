// Vercel Serverless Function — White Salary Plugin Market read-only proxy.
// Supports:
//   GET /api/plugins              -> normalized schema v2 index (API + raw fallback)
//   GET /api/plugins?source=<id>  -> plugin.py source code for safe review in modal
'use strict';

const https = require('https');

const REPO = process.env.GITHUB_REPO || 'VBHC-UHY/whitesalary-plugins';
const MARKET_SCHEMA_VERSION = 2;
const DEFAULT_ROLES = ['interceptor', 'rewriter', 'tool_provider'];
const DEFAULT_PLATFORMS = ['all'];
const PLUGIN_ID_RE = /^[a-z][a-z0-9_]{0,63}$/;

const CATEGORY_ALIASES = {
    '工具': '实用工具',
    '娱乐': '娱乐游戏',
    '社交': '社交互动',
    '天气': '天气日历',
    '翻译': '翻译语言',
    '信息': '新闻资讯',
    'AI': 'AI增强',
    '音乐': '音乐音频',
    '图片': '图片处理',
    '提醒': '提醒待办',
};

function asList(value) {
    if (value === undefined || value === null || value === '') return [];
    if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
    if (typeof value === 'string') {
        return value.replace(/，/g, ',').split(/[\n,]/).map((v) => v.trim()).filter(Boolean);
    }
    return [String(value).trim()].filter(Boolean);
}

function normalizeCategory(value) {
    const raw = String(value || '').trim();
    if (!raw) return '实用工具';
    return CATEGORY_ALIASES[raw] || raw;
}

function normalizeDependencies(value) {
    if (!value) return {};
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    const python = asList(value);
    return python.length ? { python } : {};
}

function normalizePlugin(plugin) {
    const id = String(plugin.id || '').trim();
    const roles = asList(plugin.roles);
    const platforms = asList(plugin.platforms);
    return {
        schema_version: MARKET_SCHEMA_VERSION,
        ...plugin,
        id,
        name: String(plugin.name || id),
        cn_name: String(plugin.cn_name || plugin.name || id),
        version: String(plugin.version || '1.0.0'),
        author: String(plugin.author || 'anonymous'),
        description: String(plugin.description || ''),
        full_description: String(plugin.full_description || plugin.description || ''),
        category: normalizeCategory(plugin.category),
        keywords: asList(plugin.keywords),
        triggers: asList(plugin.triggers || plugin.commands),
        commands: asList(plugin.commands || plugin.triggers),
        features: asList(plugin.features),
        usage: String(plugin.usage || ''),
        changelog: String(plugin.changelog || ''),
        notes: String(plugin.notes || ''),
        roles: roles.length ? roles : DEFAULT_ROLES,
        platforms: platforms.length ? platforms : DEFAULT_PLATFORMS,
        permissions: asList(plugin.permissions),
        requires_service: asList(plugin.requires_service || plugin.requires_services),
        assets: asList(plugin.assets),
        dependencies: normalizeDependencies(plugin.dependencies),
        downloads: Number(plugin.downloads || 0) || 0,
        rating: Number(plugin.rating || 5.0) || 5.0,
        featured: Boolean(plugin.featured),
        download_url: plugin.download_url || `https://raw.githubusercontent.com/${REPO}/main/plugins/${id}`,
    };
}

function httpsGetText(hostname, path, headers = {}, timeoutMs = 9000) {
    return new Promise((resolve, reject) => {
        const req = https.request(
            {
                hostname,
                path,
                method: 'GET',
                headers: {
                    'User-Agent': 'WhiteSalary-Plugins-View/2.0',
                    ...headers,
                },
            },
            (resp) => {
                let body = '';
                resp.setEncoding('utf8');
                resp.on('data', (chunk) => { body += chunk; });
                resp.on('end', () => {
                    resolve({ status: resp.statusCode || 0, body });
                });
            }
        );
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error('Upstream request timeout'));
        });
        req.on('error', reject);
        req.end();
    });
}

async function fetchRepoFile(relPath) {
    const token = process.env.GITHUB_TOKEN || '';
    // Prefer GitHub API when token is available (immediate consistency after push);
    // fall back to raw.githubusercontent.com if API rate-limits or fails.
    if (token) {
        try {
            const apiResp = await httpsGetText(
                'api.github.com',
                `/repos/${REPO}/contents/${relPath}`,
                {
                    Accept: 'application/vnd.github.v3+json',
                    Authorization: `token ${token}`,
                }
            );
            if (apiResp.status === 200) {
                const payload = JSON.parse(apiResp.body);
                if (payload && payload.content) {
                    return {
                        text: Buffer.from(payload.content, 'base64').toString('utf8'),
                        source: 'github-api',
                    };
                }
            }
        } catch (_) {
            // Fall through to raw.githubusercontent.com
        }
    }

    const rawResp = await httpsGetText(
        'raw.githubusercontent.com',
        `/${REPO}/main/${relPath}`
    );
    if (rawResp.status === 200) {
        return { text: rawResp.body, source: 'github-raw' };
    }

    // Final fallback: unauthenticated GitHub API
    if (!token) {
        const apiResp = await httpsGetText(
            'api.github.com',
            `/repos/${REPO}/contents/${relPath}`,
            { Accept: 'application/vnd.github.v3+json' }
        );
        if (apiResp.status === 200) {
            const payload = JSON.parse(apiResp.body);
            if (payload && payload.content) {
                return {
                    text: Buffer.from(payload.content, 'base64').toString('utf8'),
                    source: 'github-api-anon',
                };
            }
        }
    }

    const err = new Error(`Failed to fetch ${relPath} (HTTP ${rawResp.status})`);
    err.statusCode = rawResp.status === 404 ? 404 : 502;
    throw err;
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(204).end();
    }
    if (req.method !== 'GET') {
        return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    const sourceId = typeof req.query?.source === 'string' ? req.query.source.trim() : '';

    try {
        if (sourceId) {
            if (!PLUGIN_ID_RE.test(sourceId)) {
                return res.status(400).json({ success: false, error: '非法的插件 ID' });
            }
            const { text, source } = await fetchRepoFile(`plugins/${sourceId}/plugin.py`);
            res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
            return res.status(200).json({
                success: true,
                id: sourceId,
                code: text,
                source,
                raw_url: `https://raw.githubusercontent.com/${REPO}/main/plugins/${sourceId}/plugin.py`,
                github_url: `https://github.com/${REPO}/blob/main/plugins/${sourceId}/plugin.py`,
            });
        }

        const { text, source } = await fetchRepoFile('plugins.json');
        const parsed = JSON.parse(text);
        const rawPlugins = Array.isArray(parsed) ? parsed : (parsed.plugins || []);
        const plugins = rawPlugins.filter(Boolean).map(normalizePlugin);

        res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
        return res.status(200).json({
            success: true,
            schema_version: MARKET_SCHEMA_VERSION,
            repo: REPO,
            source,
            plugins,
            total_count: plugins.length,
            last_updated: parsed.last_updated || '',
        });
    } catch (err) {
        const code = err.statusCode || 500;
        return res.status(code).json({
            success: false,
            error: err.message || '加载插件数据失败',
            plugins: [],
        });
    }
};
