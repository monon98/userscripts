// ==UserScript==
// @name         Boss直聘 职位信息导出助手
// @namespace    https://github.com/monon98/userscripts
// @homepageURL  https://github.com/monon98/userscripts
// @supportURL   https://github.com/monon98/userscripts/issues
// @updateURL    https://raw.githubusercontent.com/monon98/userscripts/main/tampermonkey/boss-job-exporter.user.js
// @downloadURL  https://raw.githubusercontent.com/monon98/userscripts/main/tampermonkey/boss-job-exporter.user.js
// @version      1.0.0
// @description  在 Boss 直聘职位列表页提取当前页面的招聘职位信息，支持获取详情并导出 CSV/JSON 文件下载。可配置延时间隔、风控退避、Vue 数据提取。
// @author       plove
// @match        https://www.zhipin.com/web/geek/job*
// @match        https://www.zhipin.com/web/geek/jobs*
// @match        https://www.zhipin.com/web/geek/job-recommend*
// @match        https://www.zhipin.com/web/geek/overseas*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// ==/UserScript==

(() => {
  "use strict";

  const APP_ID = "boss-job-exporter";
  const PANEL_ID = `${APP_ID}-panel`;
  const STYLE_ID = `${APP_ID}-style`;
  const VERSION = "1.0.0";
  const MAX_JOBS = 150;

  // ==================== 可配置参数 ====================
  const CONFIG = {
    // API 请求延时范围（毫秒）
    delayMin: GM_getValue("delayMin", 500),
    delayMax: GM_getValue("delayMax", 1000),
    // 限流退避时间（毫秒）
    backoffMs: GM_getValue("backoffMs", 5000),
  };

  const BOSS_SELECTORS = {
    jobCards: [
      ".job-card-wrapper",
      ".job-card-wrap",
      ".job-card-box",
      ".job-list-box .job-card-body",
      ".rec-job-list .job-card-wrapper",
    ],
  };

  const state = {
    running: false,
    jobs: [],
    current: "空闲",
    abortController: null,
  };

  // ==================== 工具函数 ====================
  function normalizeText(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function pickDomText(root, selectors) {
    for (const selector of selectors) {
      const element = root.querySelector(selector);
      const text = normalizeText(element?.innerText || element?.textContent || "");
      if (text) return text;
    }
    return "";
  }

  function pickFirstString(obj, keys) {
    for (const key of keys) {
      const value = getDeepValue(obj, key);
      if (value !== undefined && value !== null && typeof value !== "boolean" && String(value).trim() !== "")
        return String(value).trim();
    }
    return "";
  }

  function pickBoolean(obj, keys) {
    for (const key of keys) {
      const value = getDeepValue(obj, key);
      if (typeof value === "boolean") return value;
      if (value === 1 || value === "1" || value === "true") return true;
      if (value === 0 || value === "0" || value === "false") return false;
    }
    return false;
  }

  function getDeepValue(obj, wantedKey, depth = 0, visited = new WeakSet()) {
    if (!obj || typeof obj !== "object" || depth > 8) return undefined;
    if (visited.has(obj)) return undefined;
    visited.add(obj);
    if (Object.prototype.hasOwnProperty.call(obj, wantedKey)) return obj[wantedKey];
    for (const key of Object.keys(obj)) {
      const found = getDeepValue(obj[key], wantedKey, depth + 1, visited);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  function findObjectByPredicate(root, predicate, visited = new WeakSet()) {
    if (!root || typeof root !== "object" || visited.has(root)) return null;
    visited.add(root);
    if (Array.isArray(root)) {
      for (const item of root) {
        const found = findObjectByPredicate(item, predicate, visited);
        if (found) return found;
      }
      return null;
    }
    if (predicate(root)) return root;
    for (const key of Object.keys(root)) {
      const found = findObjectByPredicate(root[key], predicate, visited);
      if (found) return found;
    }
    return null;
  }

  function collectCardsBySelectors(root, selectors) {
    const result = [];
    const seen = new Set();
    for (const selector of selectors) {
      for (const element of root.querySelectorAll(selector)) {
        if (!seen.has(element)) {
          seen.add(element);
          result.push(element);
        }
      }
    }
    return result;
  }

  function pickJobData(card) {
    let vue = null;
    try {
      vue = card.__vue__ || card.__vueParentComponent || card.__vue_app__?._component;
    } catch (e) {
      vue = null;
    }
    if (!vue) return null;
    const candidates = [
      vue.$data,
      vue.$options?.data,
      vue.data,
      vue.props,
      vue.propsData,
      vue.setupState,
      vue.proxy,
      vue.exposed,
    ];
    for (const candidate of candidates) {
      try {
        const resolved = typeof candidate === "function" ? candidate() : candidate;
        if (resolved && looksLikeJobData(resolved)) return resolved;
      } catch (e) {
        // ignore
      }
    }
    try {
      const nested = findObjectByPredicate(vue, looksLikeJobData);
      return nested || null;
    } catch (e) {
      return null;
    }
  }

  function looksLikeJobData(obj) {
    if (!obj || typeof obj !== "object") return false;
    const keys = Object.keys(obj);
    return keys.some((k) =>
      /jobName|job_name|positionName|salaryDesc|salary_desc|brandName|companyName|securityId|encryptJobId/i.test(k)
    );
  }

  function getCookie(name) {
    const match = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]*)"));
    return match ? decodeURIComponent(match[1]) : "";
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getPageWindow() {
    return unsafeWindow || window;
  }

  function getBossJobCardElements() {
    return collectCardsBySelectors(document, BOSS_SELECTORS.jobCards);
  }

  function buildBossJobDetail(card, index, processedKeys) {
    const raw = pickJobData(card) || {};
    const securityId = pickFirstString(raw, ["securityId", "security_id", "secId"]);
    const encryptJobId = pickFirstString(raw, ["encryptJobId", "encrypt_job_id", "jobId", "job_id"]);
    const lid = pickFirstString(raw, ["lid", "lId", "linkId"]);
    const jobName = pickFirstString(raw, ["jobName", "job_name", "positionName", "title"]);
    const brandName = pickFirstString(raw, ["brandName", "brand_name", "companyName", "company_name"]);
    const salaryDesc = pickFirstString(raw, ["salaryDesc", "salary_desc", "salary", "salaryRange"]);
    const cityName = pickFirstString(raw, ["cityName", "city_name", "city"]);
    const areaDistrict = pickFirstString(raw, ["areaDistrict", "area_district", "district"]);
    const businessDistrict = pickFirstString(raw, ["businessDistrict", "business_district", "businessArea"]);
    const brandScaleName = pickFirstString(raw, ["brandScaleName", "brand_scale_name", "scaleName", "scale"]);
    const brandIndustry = pickFirstString(raw, ["brandIndustry", "brand_industry", "industry"]);
    const jobLabels = Array.isArray(raw.jobLabels) ? raw.jobLabels : [];
    const skills = Array.isArray(raw.skills) ? raw.skills : [];
    let detailUrl = pickFirstString(raw, ["detailUrl", "detail_url", "href", "link"]);
    const contactName = pickFirstString(raw, ["hrName", "bossName", "contactName", "recruiterName", "contact"]);
    const communicated = pickBoolean(raw, ["contact", "isContact", "hasContact", "communicated", "isCommunicated", "hasCommunicated"]);
    if (!detailUrl && encryptJobId) detailUrl = `https://www.zhipin.com/job_detail/${encryptJobId}.html`;
    const bossOnline = pickBoolean(raw, ["bossOnline", "boss_online", "online"]);
    const goldHunter = pickBoolean(raw, ["goldHunter", "gold_hunter", "isGoldHunter"]);
    const isHeadhunter = pickBoolean(raw, ["isHeadhunter", "is_headhunter", "headhunter"]);
    const recruiterOnline = pickBoolean(raw, ["recruiterOnline", "recruiter_online"]);

    if (!jobName && !brandName && !securityId && !encryptJobId) return null;
    const key = securityId || encryptJobId || `${jobName}|${brandName}|${salaryDesc}|${index}`;
    if (processedKeys.has(key)) return null;
    processedKeys.add(key);

    return {
      key, securityId, encryptJobId, lid, jobName, brandName, salaryDesc,
      cityName, areaDistrict, businessDistrict, brandScaleName, brandIndustry,
      jobLabels, skills, detailUrl, contactName, communicated, bossOnline, goldHunter,
      isHeadhunter, recruiterOnline, detail: null,
    };
  }

  function buildBossHeaders() {
    const token = getCookie("bst");
    const headers = {
      Accept: "application/json, text/plain, */*",
      "X-Requested-With": "XMLHttpRequest",
    };
    if (token) headers["Zp_token"] = token;
    return headers;
  }

  async function fetchBossJobDetail(job, attempt = 0) {
    if (!job.securityId && !job.encryptJobId) return null;
    const params = new URLSearchParams();
    if (job.lid) params.set("lid", job.lid);
    if (job.securityId) params.set("securityId", job.securityId);
    if (job.encryptJobId) params.set("encryptJobId", job.encryptJobId);
    const url = `https://www.zhipin.com/wapi/zpgeek/job/card.json?${params.toString()}`;
    const MAX_RETRIES = 3;
    try {
      const response = await fetch(url, { headers: buildBossHeaders(), credentials: "include" });
      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        const snippet = normalizeText(bodyText).slice(0, 120);
        if (response.status === 403 || response.status === 429) {
          if (attempt < MAX_RETRIES) {
            log("warn", `触发限流（HTTP ${response.status}），等待 ${CONFIG.backoffMs / 1000} 秒后重试（${attempt + 1}/${MAX_RETRIES}）...`);
            await sleep(CONFIG.backoffMs);
            return fetchBossJobDetail(job, attempt + 1);
          }
          log("error", `限流重试耗尽（HTTP ${response.status}）：${snippet}`);
          return null;
        }
        log("warn", `详情请求失败 HTTP ${response.status}：${snippet}`);
        return null;
      }
      const data = await response.json();
      if (data && typeof data === "object" && (data.code || data.status) && (data.code || data.status) !== 0 && (data.code || data.status) !== 200) {
        const msg = data.message || data.msg || data.errorMsg || "";
        log("warn", `详情接口返回异常 code=${data.code || data.status}：${msg}`);
      }
      const zpData = data?.zpData || data?.data || data;
      const welfare = Array.isArray(zpData?.welfareList) ? zpData.welfareList
        : (Array.isArray(zpData?.welfare) ? zpData.welfare
        : (Array.isArray(getDeepValue(data, "welfareList")) ? getDeepValue(data, "welfareList") : []));
      const detail = {
        postDescription: zpData?.postDescription || zpData?.description || getDeepValue(data, "postDescription") || getDeepValue(data, "description") || "",
        address: zpData?.address || zpData?.workAddress || getDeepValue(data, "address") || getDeepValue(data, "workAddress") || "",
        activeTimeDesc: zpData?.activeTimeDesc || zpData?.activeTime || getDeepValue(data, "activeTimeDesc") || getDeepValue(data, "activeTime") || "",
        friendStatus: zpData?.friendStatus ?? getDeepValue(data, "friendStatus"),
        jobExperience: zpData?.jobExperience || zpData?.experience || getDeepValue(data, "jobExperience") || getDeepValue(data, "experience") || "",
        degreeName: zpData?.degreeName || zpData?.degree || getDeepValue(data, "degreeName") || getDeepValue(data, "degree") || "",
        welfareList: welfare,
        bossName: zpData?.bossName || zpData?.boss?.name || getDeepValue(data, "bossName") || "",
        bossTitle: zpData?.bossTitle || zpData?.boss?.title || getDeepValue(data, "bossTitle") || "",
        companyStage: zpData?.companyStage || zpData?.stage || getDeepValue(data, "companyStage") || getDeepValue(data, "stage") || "",
        companySize: zpData?.companySize || zpData?.size || getDeepValue(data, "companySize") || getDeepValue(data, "size") || "",
        companyIndustry: zpData?.companyIndustry || zpData?.industry || getDeepValue(data, "companyIndustry") || getDeepValue(data, "industry") || "",
      };
      const hasAny = Object.values(detail).some((v) => (Array.isArray(v) ? v.length : (v !== undefined && v !== null && String(v).trim() !== "")));
      if (!hasAny) {
        log("warn", "详情字段为空，接口结构可能已变更");
        try { console.debug("boss-job-detail raw:", data); } catch (e) {}
      }
      return detail;
    } catch (error) {
      if (attempt < MAX_RETRIES) {
        log("warn", `详情采集异常，重试（${attempt + 1}/${MAX_RETRIES}）：${error.message || error}`);
        await sleep(CONFIG.backoffMs);
        return fetchBossJobDetail(job, attempt + 1);
      }
      log("error", `详情采集异常（重试耗尽）：${error.message || error}`);
      return null;
    }
  }

  function collectAllJobs() {
    const cards = getBossJobCardElements();
    const processedKeys = new Set();
    const jobs = [];
    for (let i = 0; i < cards.length && jobs.length < MAX_JOBS; i++) {
      const job = buildBossJobDetail(cards[i], i, processedKeys);
      if (job) jobs.push(job);
    }
    if (jobs.length >= MAX_JOBS) {
      log("warn", `已达到单次上限 ${MAX_JOBS} 条，其余职位未采集`);
    } else if (cards.length > jobs.length) {
      log("info", `去重后保留 ${jobs.length} 条职位`);
    }
    return jobs;
  }

  function sleepInterruptible(ms) {
    return new Promise((resolve) => {
      if (!state.running) { resolve(); return; }
      const timer = setTimeout(resolve, ms);
      const check = setInterval(() => {
        if (!state.running) { clearTimeout(timer); clearInterval(check); resolve(); }
      }, 200);
      timer.unref?.();
    });
  }

  async function fetchAllDetails(jobs) {
    const list = (jobs || []).slice(0, MAX_JOBS);
    const minDelay = Math.min(CONFIG.delayMin, CONFIG.delayMax);
    const maxDelay = Math.max(CONFIG.delayMin, CONFIG.delayMax);
    for (let i = 0; i < list.length; i++) {
      if (!state.running) break;
      const job = list[i];
      state.current = `获取详情 ${i + 1}/${list.length}：${job.jobName}`;
      renderPanel();
      const detail = await fetchBossJobDetail(job);
      if (detail) job.detail = detail;
      // 最后一条不延时
      if (i < list.length - 1 && state.running) {
        const delay = minDelay + Math.random() * (maxDelay - minDelay);
        await sleepInterruptible(delay);
      }
    }
  }

  function flattenJob(job) {
    const d = job.detail || {};
    return {
      职位名称: job.jobName,
      公司名称: job.brandName,
      薪资: job.salaryDesc,
      城市: job.cityName,
      区域: job.areaDistrict,
      商圈: job.businessDistrict,
      公司规模: job.brandScaleName,
      行业: job.brandIndustry,
      融资阶段: d.companyStage || "",
      公司规模详情: d.companySize || "",
      行业详情: d.companyIndustry || "",
      工作经验: d.jobExperience || "",
      学历要求: d.degreeName || "",
      福利: (d.welfareList || []).join("、"),
      职位描述: d.postDescription || "",
      工作地址: d.address || "",
      招聘者: d.bossName || job.contactName || "",
      招聘者职位: d.bossTitle || "",
      活跃时间: d.activeTimeDesc || "",
      职位标签: (job.jobLabels || []).join("、"),
      技能要求: (job.skills || []).join("、"),
      是否猎头: job.isHeadhunter ? "是" : "否",
      是否在线: job.bossOnline ? "是" : "否",
      是否已沟通: job.communicated || job.contactName ? "是" : "否",
      职位链接: job.detailUrl || "",
    };
  }

  function toCSV(rows) {
    if (!rows.length) return "";
    const headers = Object.keys(rows[0]);
    const escape = (v) => {
      const s = String(v ?? "");
      if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
      return s;
    };
    return "\uFEFF" + [headers.join(","), ...rows.map((r) => headers.map((h) => escape(r[h])).join(","))].join("\n");
  }

  function downloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function timestampedFilename(prefix, ext) {
    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}_${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
    return `${prefix}_${ts}.${ext}`;
  }

  function exportCSV(jobs) {
    const rows = (jobs || []).slice(0, MAX_JOBS).map(flattenJob);
    const csv = toCSV(rows);
    downloadFile(csv, timestampedFilename("boss_jobs", "csv"), "text/csv;charset=utf-8");
    log("success", `已导出 ${jobs.length} 条职位为 CSV`);
  }

  function exportJSON(jobs) {
    const rows = (jobs || []).slice(0, MAX_JOBS).map(flattenJob);
    const json = JSON.stringify(rows, null, 2);
    downloadFile(json, timestampedFilename("boss_jobs", "json"), "application/json;charset=utf-8");
    log("success", `已导出 ${jobs.length} 条职位为 JSON`);
  }

  function log(level, message) {
    const text = `[${new Date().toLocaleTimeString()}] ${message}`;
    if (level === "error") console.error(text);
    else if (level === "warn") console.warn(text);
    else console.log(text);
    const logEl = document.querySelector(`#${PANEL_ID} .aj-log`);
    if (!logEl) return;
    const row = document.createElement("div");
    row.className = `aj-log-row aj-log-${level}`;
    row.textContent = text;
    logEl.appendChild(row);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function renderPanel() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const statusEl = panel.querySelector('[data-role="status"]');
    const countEl = panel.querySelector('[data-role="count"]');
    const currentEl = panel.querySelector('[data-role="current"]');
    if (statusEl) statusEl.textContent = state.running ? "采集中" : "空闲";
    if (countEl) countEl.textContent = state.jobs.length;
    if (currentEl) currentEl.textContent = state.current;
  }

  // ==================== 配置面板 ====================
  function getConfigHTML() {
    return `
      <div class="aj-config">
        <div class="aj-config-row">
          <label>延时范围 (ms):</label>
          <input type="number" data-role="delay-min" value="${CONFIG.delayMin}" min="100" max="5000" style="width:60px">
          <span> ~ </span>
          <input type="number" data-role="delay-max" value="${CONFIG.delayMax}" min="100" max="5000" style="width:60px">
        </div>
        <div class="aj-config-row">
          <label>退避时间 (ms):</label>
          <input type="number" data-role="backoff" value="${CONFIG.backoffMs}" min="1000" max="30000" style="width:80px">
        </div>
        <button class="aj-btn" data-action="save-config">保存配置</button>
      </div>
    `;
  }

  function saveConfig() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const minInput = panel.querySelector('[data-role="delay-min"]');
    const maxInput = panel.querySelector('[data-role="delay-max"]');
    const backoffInput = panel.querySelector('[data-role="backoff"]');
    if (minInput) CONFIG.delayMin = Math.max(100, parseInt(minInput.value) || 500);
    if (maxInput) CONFIG.delayMax = Math.max(CONFIG.delayMin, parseInt(maxInput.value) || 1000);
    if (backoffInput) CONFIG.backoffMs = Math.max(1000, parseInt(backoffInput.value) || 5000);
    GM_setValue("delayMin", CONFIG.delayMin);
    GM_setValue("delayMax", CONFIG.delayMax);
    GM_setValue("backoffMs", CONFIG.backoffMs);
    log("success", `配置已保存：延时 ${CONFIG.delayMin}-${CONFIG.delayMax}ms，退避 ${CONFIG.backoffMs}ms`);
  }

  function renderPanelSkeleton() {
    return `
      <div class="aj-header">
        <span class="aj-title">Boss直聘 职位导出助手 v${VERSION}</span>
        <button class="aj-close" data-action="close">&times;</button>
      </div>
      <div class="aj-body">
        <div class="aj-stats">
          <div class="aj-stat"><span class="aj-stat-label">状态</span><span class="aj-stat-value" data-role="status">空闲</span></div>
          <div class="aj-stat"><span class="aj-stat-label">职位数</span><span class="aj-stat-value" data-role="count">0</span></div>
          <div class="aj-stat"><span class="aj-stat-label">当前</span><span class="aj-stat-value" data-role="current">空闲</span></div>
        </div>
        ${getConfigHTML()}
        <div class="aj-actions">
          <button class="aj-btn aj-btn-primary" data-action="collect">采集当前页</button>
          <button class="aj-btn" data-action="fetch-detail">补全已采集职位的详情</button>
          <button class="aj-btn" data-action="stop">停止采集</button>
          <button class="aj-btn" data-action="export-csv">导出 CSV</button>
          <button class="aj-btn" data-action="export-json">导出 JSON</button>
        </div>
        <div class="aj-log"></div>
      </div>
    `;
  }

  function mountPanel() {
    if (document.getElementById(PANEL_ID)) return;
    const panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = renderPanelSkeleton();
    document.body.appendChild(panel);
    panel.addEventListener("click", handlePanelClick);
  }

  function handlePanelClick(e) {
    const action = e.target?.dataset?.action;
    if (!action) return;
    switch (action) {
      case "close":
        document.getElementById(PANEL_ID)?.remove();
        break;
      case "collect":
        collectJobs();
        break;
       case "fetch-detail":
         collectDetails();
         break;
       case "stop":
         if (state.running) { state.running = false; log("warn", "已请求停止"); }
         break;
      case "export-csv":
        if (state.jobs.length) exportCSV(state.jobs);
        else log("warn", "没有可导出的职位数据");
        break;
      case "export-json":
        if (state.jobs.length) exportJSON(state.jobs);
        else log("warn", "没有可导出的职位数据");
        break;
      case "save-config":
        saveConfig();
        break;
    }
  }

  async function collectJobs() {
    if (state.running) return;
    state.running = true;
    state.current = "采集中...";
    renderPanel();
    try {
      const jobs = collectAllJobs().slice(0, MAX_JOBS);
      state.jobs = jobs;
      log("success", `提取到 ${jobs.length} 条职位（上限 ${MAX_JOBS}）`);
    } catch (error) {
      log("error", `采集异常：${error.message || error}`);
    } finally {
      state.running = false;
      state.current = "空闲";
      renderPanel();
    }
  }

  async function collectDetails() {
    if (state.running || !state.jobs.length) {
      if (!state.jobs.length) log("warn", "请先采集职位");
      return;
    }
    state.running = true;
    state.current = "获取详情中...";
    renderPanel();
    try {
      await fetchAllDetails(state.jobs);
      if (state.running) log("success", "详情采集完成");
      else log("warn", "详情采集已停止");
    } catch (error) {
      log("error", `详情采集异常：${error.message || error}`);
    } finally {
      state.running = false;
      state.current = "空闲";
      renderPanel();
    }
  }

  function init() {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${PANEL_ID} {
        position: fixed; right: 20px; bottom: 20px; width: 340px;
        background: #fff; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.15);
        z-index: 99999; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        font-size: 13px; overflow: hidden;
      }
      #${PANEL_ID} .aj-header {
        display: flex; justify-content: space-between; align-items: center;
        padding: 10px 14px; background: #00c2a0; color: #fff; font-weight: 600;
      }
      #${PANEL_ID} .aj-close { background: none; border: none; color: #fff; font-size: 18px; cursor: pointer; }
      #${PANEL_ID} .aj-body { padding: 12px; }
      #${PANEL_ID} .aj-stats { display: flex; gap: 8px; margin-bottom: 10px; }
      #${PANEL_ID} .aj-stat { flex: 1; text-align: center; padding: 6px; background: #f5f5f5; border-radius: 6px; }
      #${PANEL_ID} .aj-stat-label { display: block; font-size: 11px; color: #888; }
      #${PANEL_ID} .aj-stat-value { display: block; font-weight: 600; color: #333; }
      #${PANEL_ID} .aj-config { margin-bottom: 10px; padding: 8px; background: #f9f9f9; border-radius: 6px; }
      #${PANEL_ID} .aj-config-row { display: flex; align-items: center; gap: 4px; margin-bottom: 4px; font-size: 12px; }
      #${PANEL_ID} .aj-config-row label { min-width: 90px; }
      #${PANEL_ID} .aj-config-row input { padding: 2px 4px; border: 1px solid #ddd; border-radius: 4px; }
      #${PANEL_ID} .aj-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
      #${PANEL_ID} .aj-btn {
        flex: 1; min-width: 80px; padding: 6px 8px; border: 1px solid #ddd;
        border-radius: 6px; background: #fff; cursor: pointer; font-size: 12px;
      }
      #${PANEL_ID} .aj-btn-primary { background: #00c2a0; color: #fff; border-color: #00c2a0; }
      #${PANEL_ID} .aj-log {
        max-height: 120px; overflow-y: auto; font-size: 11px; color: #666;
        background: #f9f9f9; border-radius: 6px; padding: 6px;
      }
      #${PANEL_ID} .aj-log-row { margin-bottom: 2px; }
      #${PANEL_ID} .aj-log-success { color: #2e7d32; }
      #${PANEL_ID} .aj-log-warn { color: #f57c00; }
      #${PANEL_ID} .aj-log-error { color: #d32f2f; }
    `;
    document.head.appendChild(style);
    mountPanel();
    log("info", "Boss直聘职位导出助手已加载，点击「采集当前页」开始");
    log("info", `当前配置：延时 ${CONFIG.delayMin}-${CONFIG.delayMax}ms，退避 ${CONFIG.backoffMs}ms；单次最多 ${MAX_JOBS} 条`);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
