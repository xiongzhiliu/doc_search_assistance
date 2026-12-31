import { describe, expect, it } from 'vitest';
import {
  buildChatPayloadMessages,
  extractFirstImageDataUrlFromHtml,
  normalizeApiBaseUrl,
  renderAiMarkdownToSafeHtml,
} from '../../src/ai/aiService';
import { DEFAULT_AI_CONFIG } from '../../src/storage/db';

describe('AI 服务路由规范化、多模态图片载荷与安全 Markdown 引用渲染', () => {
  it('规范化各类 OpenAI 兼容路由格式', () => {
    expect(normalizeApiBaseUrl('http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/v1');
    expect(normalizeApiBaseUrl('http://127.0.0.1:8000/v1/chat/completions')).toBe(
      'http://127.0.0.1:8000/v1',
    );
    expect(normalizeApiBaseUrl('http://localhost:1234/v1/models/')).toBe(
      'http://localhost:1234/v1',
    );
  });

  it('无图片时发送纯文本 content，含图片时自动构建标准 OpenAI 多模态 image_url 数组', () => {
    const textOnly = buildChatPayloadMessages({
      config: { ...DEFAULT_AI_CONFIG, selectedModel: 'qwen2.5:7b' },
      userPrompt: '简述 OFDM 原理',
      history: [],
      contextPages: [],
    });
    const lastTextMsg = textOnly[textOnly.length - 1];
    expect(typeof lastTextMsg?.content).toBe('string');

    const multimodal = buildChatPayloadMessages({
      config: { ...DEFAULT_AI_CONFIG, selectedModel: 'gpt-4o' },
      userPrompt: '求解图中电路传输函数',
      images: [{ id: 'img1', name: 'prob.jpg', dataUrl: 'data:image/jpeg;base64,AAAA' }],
      history: [],
      contextPages: [],
    });
    const lastMultiMsg = multimodal[multimodal.length - 1];
    expect(Array.isArray(lastMultiMsg?.content)).toBe(true);
    if (Array.isArray(lastMultiMsg?.content)) {
      expect(lastMultiMsg.content[0]?.type).toBe('text');
      expect(lastMultiMsg.content[1]).toEqual({
        type: 'image_url',
        image_url: { url: 'data:image/jpeg;base64,AAAA' },
      });
    }
  });

  it('支持直接附加 PPT/PDF/照片页面作为文件输入（图文与纯文字模式均正确构建）', () => {
    const withImg = buildChatPayloadMessages({
      config: { ...DEFAULT_AI_CONFIG, selectedModel: 'gpt-4o' },
      userPrompt: '请推导这一页的公式',
      attachedPages: [
        {
          id: 'att-1',
          docId: 'doc-ppt',
          docName: '第3章_OFDM.pptx',
          pageNumber: 12,
          pageTitle: '循环前缀 CP 作用',
          format: 'pptx',
          text: '循环前缀 CP 用于消除符号间干扰 ISI 与载波间干扰 ICI。',
          imageDataUrl: 'data:image/png;base64,BBBB',
          includeImage: true,
        },
      ],
      history: [],
      contextPages: [],
    });
    const lastWithImg = withImg[withImg.length - 1];
    expect(Array.isArray(lastWithImg?.content)).toBe(true);
    if (Array.isArray(lastWithImg?.content)) {
      const textPart = lastWithImg.content[0];
      expect(textPart?.type).toBe('text');
      if (textPart?.type === 'text') {
        expect(textPart.text).toContain('第3章_OFDM.pptx 第12页');
        expect(textPart.text).toContain('循环前缀 CP');
      }
      expect(lastWithImg.content[1]).toEqual({
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,BBBB' },
      });
    }

    const textOnlyAttached = buildChatPayloadMessages({
      config: { ...DEFAULT_AI_CONFIG, selectedModel: 'deepseek-r1:8b' },
      userPrompt: '总结本页',
      attachedPages: [
        {
          id: 'att-2',
          docId: 'doc-ppt',
          docName: '第3章_OFDM.pptx',
          pageNumber: 12,
          format: 'pptx',
          text: '循环前缀 CP 长度应大于最大多径时延扩展。',
          imageDataUrl: 'data:image/png;base64,BBBB',
          includeImage: false,
        },
      ],
      history: [],
      contextPages: [],
    });
    const lastTextOnly = textOnlyAttached[textOnlyAttached.length - 1];
    expect(typeof lastTextOnly?.content).toBe('string');
    if (typeof lastTextOnly?.content === 'string') {
      expect(lastTextOnly.content).toContain('最大多径时延扩展');
    }

    expect(
      extractFirstImageDataUrlFromHtml(
        '<div><img src="data:image/jpeg;base64,XYZ123" alt="图1" /></div>',
      ),
    ).toBe('data:image/jpeg;base64,XYZ123');
    expect(extractFirstImageDataUrlFromHtml('<p>无图片</p>')).toBeUndefined();
  });

  it('安全转义 HTML 并将已知页码引用转换为可点击按钮', () => {
    const html = renderAiMarkdownToSafeHtml(
      '结论：**路径损耗**见 [第2章.pdf 第5页]，禁止 <script>alert(1)</script>',
      [{ docId: 'doc-1', docName: '第2章.pdf', pageNumber: 5 }],
    );
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('<strong>路径损耗</strong>');
    expect(html).toContain('data-ai-doc="doc-1"');
    expect(html).toContain('data-ai-page="5"');
  });
});
