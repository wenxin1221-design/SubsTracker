// @ts-check
/**
 * Vitest 配置文件
 *
 * 用 @cloudflare/vitest-plugin 把单测跑在真实的 workerd 运行时里，
 * 这样 KV / fetch / crypto.subtle 等 Cloudflare 平台 API 不需要 mock 即可工作。
 *
 * 用法：
 *   npm test          # 跑一次（CI）
 *   npm run test:watch # watch 模式
 */
import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

export default defineConfig({
  // 让 vite 把 .html 当作文本字符串 import（与 wrangler 生产环境的 text loader 行为一致）
  assetsInclude: ['**/*.html'],
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: '2024-09-23',
        compatibilityFlags: ['nodejs_compat'],
        kvNamespaces: ['SUBSCRIPTIONS_KV']
      },
      // 使用本地 KV 配置，测试不会连接生产 namespace。
      wrangler: {
        configPath: './wrangler.dev.toml'
      }
    })
  ],
  test: {
    include: ['tests/**/*.test.js']
  }
});
