# R08 - bg-landing-form

`bg-*` 和裸 `bg` 是父容器的装饰背景。整体导出 bg 节点，子树像素随图片一起保留。

## 几何和挂载

- 读取 `prepare_slices` 清单的 `background`。父容器尺寸依其自身设计盒。背景位置取背景导出盒相对父边界的有符号坐标，尺寸取背景导出盒宽高。
- 默认保留原 PNG 边界。H5 工作区配置 `slice.trimTransparentBackgrounds: true` 时可裁全透明边，只有字节更小且裁剪成功才采用。清单的 `crop` 保留原 PNG 宽高及裁剪框（文件像素）。`background.x/y/width/height` 已补偿裁边，仍是设计单位，生成 CSS 时只乘一次 `unit.scale`。
- `mount: parent` 用真实位置和大小写 `background-position`、`background-size`、`background-repeat: no-repeat`。以 `background-origin: border-box` 与设计原点对齐。设计要求裁剪的宽背景仍按原宽和负偏移绘制。
- `mount: overflow` 在父容器加 `data-d2c-background-layer="背景节点ID"`。使用这个确切属性选择器的 `::before` 生成独立绝对背景层，保留设计要求露出的部分。父定位、隔离层叠，装饰位于内容下方，`pointer-events: none`。已有剪裁祖先沿用设计设置。存在边框时补偿绝对定位包含块的原点差。
- 产物沿用布局节点自己的 `data-node-id`，必要时按节点覆盖规则标注背景溯源。bg 子树不单独展开，普通前景 img、内联背景、空 div 和未声明的伪元素不作为 bg 落地形式。

## 示例

父宽 750px，背景实际宽 728px、高 464px，左边内缩 11px：

```scss
.coupon {
  background-image: url("coupon.png");
  background-origin: border-box;
  background-repeat: no-repeat;
  background-position: 11px 0;
  background-size: 728px 464px;
}
```

背景宽 772px、高 486px，左边超出 11px，设计保留溢出：

```scss
.coupon {
  position: relative;
  isolation: isolate;
  overflow: visible;
}
[data-d2c-background-layer="1:2"]::before {
  content: '';
  position: absolute;
  left: -11px;
  top: 0;
  width: 772px;
  height: 486px;
  z-index: -1;
  pointer-events: none;
  background: url("coupon.png") no-repeat 0 0 / 100% 100%;
}
```

图已裁透明边时，独立层的 left/top/width/height 与父背景使用同一份已补偿几何。例中 `100% 100%` 贴合的是独立背景层自己的实际尺寸。
