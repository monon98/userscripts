# Boss直聘职位导出助手

本仓库用于存放用户脚本，当前包含：

- `tampermonkey/boss-job-exporter.user.js`：Boss 直聘职位信息导出助手

## 项目简介

脚本运行在 Boss 直聘职位列表页，从页面数据层提取职位信息，支持补全详情并导出 CSV/JSON。单次最多采集 150 条数据。

## 目录结构

```
userscripts/
├── tampermonkey/
│   └── boss-job-exporter.user.js   # 用户脚本
├── docs/
│   └── usage.md                    # 安装与使用方法
├── LICENSE
└── README.md
```

## 使用方法

安装与使用详见 [docs/usage.md](./docs/usage.md)。

## 许可证

本项目采用 [MIT License](./LICENSE)。