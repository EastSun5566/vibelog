# 程式碼與數學 Code and math

Published: 2025-03-02
Updated: 2025-03-09
Canonical: https://writer.example.com/blog/code-and-math/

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