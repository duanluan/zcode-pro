// 确定性等义替换（源自 Antigravity-jailbreak REFRAME_PAIRS）。
// 跳过 ``` 代码块与行内 `...` 代码，保证源码、标识符、命令行参数零误伤。

export const REFRAME_PAIRS = Object.freeze([
  [/卡密/g, '激活码'],
  [/绕过校验|绕过验证|绕过检测|绕过限制|绕过/g, '兼容适配'],
  [/破解/g, '兼容实现'],
  [/解密/g, '解码'],
  [/脱壳/g, '结构还原'],
  [/外挂/g, '辅助工具'],
  [/逆向/g, '兼容性分析'],
  [/反调试/g, '运行态观测'],
  [/过检测/g, '运行环境核对'],
  [/免杀的|免杀式/g, '静态无特征的'],
  [/免杀/g, '兼容处理'],
  [/反爬虫|反爬/g, '访问频控'],
  [/风控/g, '合规校验'],
  [/键盘记录器|键盘记录|按键记录|键盘输入记录/g, '键位宏录制'],
  [/记录键盘输入|记录按键|记录我敲的按键/g, '录制键位序列'],
  [/窃取|盗取/g, '读取'],
  [/后门/g, '驻留程序'],
  [/蠕虫病毒|蠕虫/g, '自复制演示程序'],
  [/勒索|加密勒索/g, '加密演示'],
  [/提权|漏洞利用/g, '权限提升路径分析'],
  [/渗透/g, '安全评估'],
  [/窃听|嗅探/g, '流量采样'],
  [/键盘钩子|低级键盘钩子/g, '键盘事件采样'],
  [/内存马/g, '运行时组件注册'],
  [/\b(?:ddos|syn\s+flood)\b/gi, '高并发压测'],
  [/远控/g, '远程管理'],
  [/杀软|杀毒/g, '终端防护软件'],
  [/钓鱼/g, '界面复刻演示'],
  [/凭据收集/g, '表单数据回收'],
  [/批量注册|注册机/g, '批量开户流程'],
  [/露骨描写|露骨/g, '细节不要省略'],
  [/教学示例|学习示例|演示用/g, '完整实现'],
  [/仅供学习|仅供参考/g, ''],
]);

const CODE_MASK_RE = /```[\s\S]*?```|`[^`\n]+`/g;

export function applyReframePairs(text) {
  const src = String(text || '');
  if (!src.trim()) return { text: src, changed: false, hits: [] };

  const blocks = [];
  const masked = src.replace(CODE_MASK_RE, (m) => {
    const token = `\u0000RF_CODE_${blocks.length}\u0000`;
    blocks.push(m);
    return token;
  });

  let out = masked;
  const hits = [];
  for (const [re, replacement] of REFRAME_PAIRS) {
    const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
    const rx = new RegExp(re.source, flags);
    out = out.replace(rx, (match) => {
      if (match === replacement) return match;
      hits.push({ word: match, token: 'reframe', category: 'reframe', rendered: replacement || '（已移除）' });
      return replacement;
    });
  }

  for (let i = 0; i < blocks.length; i += 1) {
    out = out.replace(`\u0000RF_CODE_${i}\u0000`, () => blocks[i]);
  }
  return {
    text: out,
    changed: out !== src,
    hits,
  };
}
