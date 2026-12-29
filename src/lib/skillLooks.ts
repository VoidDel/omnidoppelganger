/** Display titles and single-character seals for the 16 built-in skills (`秘籍`). */
export const SKILL_LOOKS: Record<string, { title: string; seal: string }> = {
  "commit-message": { title: "提交说明", seal: "记" },
  "code-review": { title: "审查改动", seal: "审" },
  debugging: { title: "系统排错", seal: "究" },
  "writing-tests": { title: "编写测试", seal: "验" },
  "e2e-verification": { title: "端到端验收", seal: "测" },
  refactoring: { title: "安全重构", seal: "理" },
  "writing-docs": { title: "撰写文档", seal: "述" },
  "frontend-design": { title: "界面设计", seal: "绘" },
  "release-notes": { title: "发布说明", seal: "告" },
  "security-review": { title: "安全审查", seal: "防" },
  "plugin-authoring": { title: "炼制灵宝", seal: "宝" },
  docx: { title: "Word 文档", seal: "文" },
  xlsx: { title: "Excel 表格", seal: "表" },
  pptx: { title: "PPT 演示", seal: "演" },
  pdf: { title: "PDF 文件", seal: "印" },
  image: { title: "画图", seal: "绘" },
};
