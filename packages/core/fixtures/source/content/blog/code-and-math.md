---
title: 程式碼與數學 Code and math
description: 這篇文章測試中文段落、程式碼區塊與數學式。This post mixes Chinese and English.
date: '2025-03-02T08:30:00.000Z'
slug: code-and-math
updatedDate: '2025-03-09T10:00:00.000Z'
tags:
  - name: 數學
    slug: 數學
  - name: Design
    slug: design
  - name: TypeScript
    slug: typescript
---

這篇文章測試中文段落、程式碼區塊與數學式。This post mixes Chinese and English.

## 安裝 Install

```ts line-start=10 [11-12]
export function add(a: number, b: number): number {
  const sum = a + b;
  return sum;
}
```

```bash wrap-code
pnpm add @vibelog/engine --filter app -- a-very-long-argument-that-should-wrap-in-the-rendered-code-block
```

## 數學 Math

Inline math $e^{i\pi} + 1 = 0$ and a block:

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$

### Nested heading

- [x] Task done
- [ ] Task pending

| Column | 值 |
| --- | --- |
| a | 1 |

![External image](https://images.example.com/photo.png)

> [!NOTE]
> A GitHub style alert.

Term
: Definition list item :smile:
