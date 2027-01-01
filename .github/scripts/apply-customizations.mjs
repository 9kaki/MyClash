import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

function filePath(relativePath) {
  return path.join(root, relativePath);
}

function read(relativePath) {
  return fs.readFileSync(filePath(relativePath), 'utf8');
}

function writeIfChanged(relativePath, content) {
  const target = filePath(relativePath);
  const previous = fs.readFileSync(target, 'utf8');
  if (previous !== content) {
    fs.writeFileSync(target, content);
    console.log('updated ' + relativePath);
    return true;
  }
  console.log('unchanged ' + relativePath);
  return false;
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

// 统一按 LF 处理，写回时恢复原文件的行尾，避免上游改用 CRLF 后硬编码的 \n 匹配失效
function applyPatch(relativePath, patch, options) {
  const original = read(relativePath);
  const eol = detectEol(original);
  const patched = patch(original.replace(/\r\n/g, '\n'), options);
  return writeIfChanged(
    relativePath,
    eol === '\n' ? patched : patched.replace(/\n/g, '\r\n'),
  );
}

const disabledProxyGroups = new Set([
  'Apple',
  'Line',
  'Netflix',
  'Spotify',
  'Crypto',
  'Patreon',
  'EHentai',
  'Reddit',
]);

const disabledProxyRules = new Map([
  ['apple', 'Apple'],
  ['apple_ip', 'Apple'],
  ['line', 'Line'],
  ['netflix', 'Netflix'],
  ['netflix_ip', 'Netflix'],
  ['spotify', 'Spotify'],
  ['spotify_ip', 'Spotify'],
  ['cryptocurrency', 'Crypto'],
  ['patreon', 'Patreon'],
  ['ehentai', 'EHentai'],
  ['reddit', 'Reddit'],
]);

function disableSelectedProxyGroups(text) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let inProxyGroups = false;
  let disabledGroup = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (line === 'proxy-groups:') {
      inProxyGroups = true;
      disabledGroup = null;
      continue;
    }

    if (inProxyGroups && /^[A-Za-z0-9_-]+:\s*$/.test(line)) {
      inProxyGroups = false;
      disabledGroup = null;
    }

    if (!inProxyGroups) {
      continue;
    }

    const groupMatch = line.match(/^  - name:\s*['"]([^'"]+)['"]\s*$/);
    if (groupMatch) {
      disabledGroup = disabledProxyGroups.has(groupMatch[1])
        ? groupMatch[1]
        : null;
    }

    if (disabledGroup && !line.trimStart().startsWith('#')) {
      lines[index] = line.trim() ? '  # ' + line.trimStart() : '  #';
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const ruleMatch = lines[index].match(
      /^  - RULE-SET,([^,]+),([^,\s]+)(?:,.*)?$/,
    );
    if (
      ruleMatch &&
      disabledProxyRules.get(ruleMatch[1]) === ruleMatch[2]
    ) {
      lines[index] = '  # ' + lines[index].trimStart();
    }
  }

  return lines.join(newline);
}

const embyProviders = [
  { name: 'emby_direct', source: 'emby-direct' },
  { name: 'emby_proxy', source: 'emby-proxy' },
];

function ruleProviderBaseName(text) {
  if (/\bconst domainRuleProviderBase\s*=/.test(text)) return 'domainRuleProviderBase';
  if (/\bconst ruleProviderCommonDomain\s*=/.test(text)) return 'ruleProviderCommonDomain';
  throw new Error('missing domain rule provider base');
}

// 规则集 URL 末尾路径需与 path-in-bundle 去掉 geo/ 后保持一致
function embyRuleProviderUrl(source) {
  return `https://raw.githubusercontent.com/9kaki/emby-rules/main/geosite/${source}.mrs`;
}

function scriptEmbyProviders(pathInBundle, ruleProviderBase) {
  return embyProviders
    .map(({ name, source }) => {
      const lines = [
        `      ${name}: {`,
        `        ...${ruleProviderBase},`,
        `        url: '${embyRuleProviderUrl(source)}',`,
        `        path: './ruleset/${name}.mrs',`,
      ];
      if (pathInBundle) {
        lines.push(`        'path-in-bundle': 'geo/geosite/${source}.mrs',`);
      }
      lines.push('      },');
      return lines.join('\n');
    })
    .join('\n');
}

function configEmbyProviders(pathInBundle) {
  return embyProviders
    .map(({ name, source }) => {
      const lines = [
        `  ${name}:`,
        '    <<: *rule_providers_domain',
        `    url: '${embyRuleProviderUrl(source)}'`,
        `    path: './ruleset/${name}.mrs'`,
      ];
      if (pathInBundle) {
        lines.push(`    path-in-bundle: 'geo/geosite/${source}.mrs'`);
      }
      return lines.join('\n');
    })
    .join('\n');
}

function patchScript(text, { scriptPath, pathInBundle }) {
  const overrides = {
    Microsoft: 'false',
    Apple: 'false',
    Line: 'false',
    Netflix: 'false',
    Spotify: 'false',
    PayPal: 'false',
    Patreon: 'false',
    EHentai: 'false',
    GitHub: 'true',
    Crypto: 'false',
    Reddit: 'false',
  };

  for (const [key, value] of Object.entries(overrides)) {
    const option = new RegExp(
      '(^\\s*' + key + ':\\s*)(?:true|false)(\\s*,\\s*//[^\\n]*)$',
      'm',
    );
    if (!option.test(text)) {
      throw new Error('missing script option: ' + key + ' in ' + scriptPath);
    }
    text = text.replace(option, (_, prefix, suffix) => prefix + value + suffix);
  }

  const ruleProviderBase = ruleProviderBaseName(text);

  // 上游 cb0c17b 起分流组改为工厂函数 createFunctionalGroupConfig('Emby', {...})，
  // 旧格式是原生对象 { name: 'Emby', providers: {...}, rules: [...] }，两种都处理。
  const factoryMarker = "  createFunctionalGroupConfig('Emby', {";
  const factoryStart = text.indexOf(factoryMarker);
  if (factoryStart >= 0) {
    const factoryEnd = text.indexOf('\n  }),', factoryStart);
    if (factoryEnd < 0) {
      throw new Error('cannot locate the end of the Emby service in ' + scriptPath);
    }
    let block = text.slice(factoryStart, factoryEnd);

    // 合并/重跑可能残留旧定制，先移除再重新生成，保证幂等
    block = block.replace(
      /^    providers: \{[\s\S]*?^    \},\n/m,
      '',
    );
    block = block.replace(
      /^\s*'RULE-SET,emby_(?:direct|proxy),[^']*',\n/gm,
      '',
    );
    // 上游的 Emby 进程规则会绕过域名直连/代理分流，直接移除
    block = block.replace(/^\s*'PROCESS-NAME,[^']+,Emby',\n/gm, '');

    const providers = embyProviders
      .map(({ name, source }) => {
        const lines = [
          `      ${name}: {`,
          `        ...${ruleProviderBase},`,
          `        url: '${embyRuleProviderUrl(source)}',`,
          `        path: './ruleset/${name}.mrs',`,
        ];
        if (pathInBundle) {
          lines.push(`        'path-in-bundle': 'geo/geosite/${source}.mrs',`);
        }
        lines.push('      },');
        return lines.join('\n');
      })
      .join('\n');
    const providersBlock = '    providers: {\n' + providers + '\n    },\n';

    if (!/^    rules: \[$/m.test(block)) {
      throw new Error('missing Emby rules array in ' + scriptPath);
    }
    block = block.replace(
      /^    rules: \[$/m,
      providersBlock +
        '    rules: [\n' +
        "      'RULE-SET,emby_direct,直连',\n" +
        "      'RULE-SET,emby_proxy,Emby',",
    );

    return text.slice(0, factoryStart) + block + text.slice(factoryEnd);
  }

  const marker = "    name: 'Emby',";
  const start = text.indexOf(marker);
  if (start < 0) {
    throw new Error('missing Emby service in ' + scriptPath);
  }
  const end = text.indexOf('\n  },\n  {', start);
  if (end < 0) {
    throw new Error('cannot locate the end of the Emby service in ' + scriptPath);
  }

  let block = text.slice(start, end);
  return text.slice(0, start) + block + text.slice(end);
}

function patchConfig(text, { configPath, pathInBundle }) {
  // 合并可能保留旧定制块（旧 URL / path-in-bundle），统一移除后重新生成
  text = text.replace(/^  emby_(?:direct|proxy):\n(?:    .*\n)+/gm, '');

  const providers = configEmbyProviders(pathInBundle);
  const marker = '\n  emby:\n';
  const index = text.indexOf(marker);
  if (index < 0) {
    throw new Error('missing base Emby provider in ' + configPath);
  }
  text = text.slice(0, index + 1) + providers + '\n' + text.slice(index + 1);

  function addRule(rule) {
    const line = '  - ' + rule + '\n';
    if (text.includes(line)) {
      return;
    }
    const anchor = '  - RULE-SET,emby,Emby\n';
    const anchorIndex = text.indexOf(anchor);
    if (anchorIndex < 0) {
      throw new Error('missing Emby rule anchor in ' + configPath);
    }
    text = text.slice(0, anchorIndex) + line + text.slice(anchorIndex);
  }

  addRule('RULE-SET,emby_direct,直连');
  addRule('RULE-SET,emby_proxy,Emby');

  text = text.replace(
    /^(\s*)- PROCESS-NAME,([^\r\n]+,Emby)$/gm,
    (_, indent, body) => indent + '# - PROCESS-NAME,' + body,
  );

  text = disableSelectedProxyGroups(text);

  return text;
}

// 定制移除了 Emby 进程规则（会绕过 emby_direct/emby_proxy 域名分流），
// 上游规则顺序测试断言进程规则存在，改为断言定制规则排在默认规则集之前。
// 测试文件改动不会被同步工作流提交，只在当次 Validate 生效，下次同步重新打上。
function patchTest(text) {
  const old =
    "      h.assert(embyProcess !== -1 && embyProcess < embyRuleSet, 'Emby 进程规则应排在规则集规则之前');";
  if (!text.includes(old)) {
    if (text.includes('emby_direct 规则应排在规则集规则之前')) return text;
    throw new Error('missing Emby process rule assertion in Test/suites/integration.js');
  }
  return text.replace(
    old,
    "      const embyDirect = out.rules.indexOf('RULE-SET,emby_direct,直连');\n" +
      "      h.assert(embyDirect !== -1 && embyDirect < embyRuleSet, 'emby_direct 规则应排在规则集规则之前');",
  );
}

const targets = [
  {
    scriptPath: 'Script/mihomoScript.js',
    configPath: 'Config/mihomoConfig.yaml',
    pathInBundle: true,
  },
  {
    scriptPath: 'Script/concordScript.js',
    configPath: 'Config/concordConfig.yaml',
    pathInBundle: false,
  },
];

let changed = false;
changed = applyPatch('Test/suites/integration.js', patchTest, {}) || changed;
for (const target of targets) {
  const scriptChanged = applyPatch(target.scriptPath, patchScript, target);
  const configChanged = applyPatch(target.configPath, patchConfig, target);
  changed = scriptChanged || configChanged || changed;
}

if (!changed) {
  console.log('customizations already applied');
}
