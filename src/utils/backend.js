// ============================================================
// 后端(Supabase)连接诊断
// 把底层报错(fetch 失败 / RLS / 缺表 …)翻译成用户能看懂的原因,
// 避免「后端挂了 → 页面空白 → 像是数据丢了」的误导。
// 演示模式(未配置 Supabase)不会触发这些分支。
// ============================================================

/** fetch 层面的失败:域名解析不了、连接被拒、超时等 */
const NETWORK_RE =
  /failed to fetch|fetch failed|networkerror|network error|load failed|network request failed|econnrefused|enotfound|nxdomain|getaddrinfo|err_connection|err_name_not_resolved|err_address_unreachable|timed? ?out|dns/i

/** 当前构建内联的 Supabase 主机名(排障时直接展示) */
export function backendHost() {
  const url = import.meta.env.VITE_SUPABASE_URL || ''
  if (!url) return ''
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function rawOf(error) {
  if (!error) return ''
  if (typeof error === 'string') return error
  const parts = [error.message, error.details, error.hint].filter(Boolean)
  if (parts.length) return parts.join(' · ')
  try {
    return String(error)
  } catch {
    return ''
  }
}

/**
 * 归一化 Supabase 错误。
 * @param {any} error supabase 返回的 error 对象,或 fetch 抛出的异常
 * @returns {{kind: string, title: string, message: string, detail: string, host: string}}
 */
export function describeBackendError(error) {
  const raw = rawOf(error)
  const code = String(error?.code || error?.status || '')
  const host = backendHost()
  const base = { kind: 'unknown', title: '数据读取失败', message: '', detail: raw, host }

  if (!raw) {
    return {
      ...base,
      message: '后端没有返回具体原因。点「重试」再试一次;若一直失败,请检查 Supabase 项目的运行状态。'
    }
  }

  // 1. 网络/DNS:最常见,通常就是项目被暂停或删除
  if (NETWORK_RE.test(raw) || code === 'NETWORK') {
    return {
      ...base,
      kind: 'network',
      title: '连不上后端数据库',
      message:
        `浏览器无法连接 ${host || 'Supabase'},因此计划列表与各模块内容都读不出来。` +
        '数据本身通常没有丢,连接恢复后点「重试」即可。' +
        '常见原因:Supabase 免费项目闲置被暂停、项目已被删除,或当前网络解析不到该域名。'
    }
  }

  // 2. 密钥/权限
  if (
    /jwt|invalid api key|apikey|unauthorized|permission denied|row-level security|rls|not authorized/i.test(raw) ||
    code === '401' ||
    code === '403'
  ) {
    return {
      ...base,
      kind: 'auth',
      title: '后端拒绝访问(密钥或权限)',
      message:
        '连接是通的,但这次请求被拒绝。可能是 VITE_SUPABASE_ANON_KEY 已失效(例如项目重建后换了密钥),' +
        '或数据库 RLS 策略不允读取。请核对部署平台与本地 .env 里的 URL / anon key 是否属于同一个项目。'
    }
  }

  // 3. 表结构缺失
  if (/does not exist|schema cache|42P01|PGRST205|relation .* not found/i.test(raw)) {
    return {
      ...base,
      kind: 'schema',
      title: '数据库还缺表或字段',
      message:
        '能连上项目,但缺少需要的数据表/列。请在这个 Supabase 项目的 SQL Editor 里执行仓库中的 supabase/schema.sql,再回来重试。'
    }
  }

  return {
    ...base,
    message: '后端返回了错误,展开下面的详情可以看到原始报文,便于排查。'
  }
}
