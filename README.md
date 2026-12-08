# 航空货运配载工作台

工作台从提单和小时货源 Excel 计算配载计划。全屏 3D 场景支持逐轮播放、暂停和定位，四周面板可独立收起。上传工作簿后可确认方案、记录暂缓，或导出 CSV 和审阅记录。

- 集货计划默认显示各提单的配货，并按货批区分普货、敏感普货、干电和锂电。库存回放按产出小时结束时刻入库，按计划提货时刻扣减货源，跨轮保留库存。回放中，本轮待提的货批摆放在各自的集货位，提货时由叉车移出。摆位、托盘数量和叉车用时为示意。
- 舱容视图以提单计划方数为基准，使用实配方数显示已填体积、缺口和满配比例。轴向尺寸和货物外观为示意。
- 同仓同轮双屏比较 Portfolio16 + Swap、Portfolio16、固定 09、先到先得，并支持单独查看已核验的同轮互换前版本。工作台在打开对照算法时复跑并独立核验该算法。评估指标独立展示数据来源、10 月 3 日至 17 日的统计范围、分母及计算公式。
- 跨算法对照使用不同的连续库存账本。人工选案可确认推荐方案或通过同轮守恒核验的互换前版本。

## 厂区总览

上传赛方提单与货源 Excel 后，工作台按原有子仓编号生成厂区。每个子仓分为存货和集货两块区域，货位数按时段峰值估算，点进子仓可查看当轮全部提单。页面初次打开等待导入，演示样例可通过导入面板打开。厂区位数计算假设和空运货站公开资料见 [厂区容量](docs/厂区容量.md)。

## 运行

使用 Docker Compose：

```bash
docker compose up --build -d
```

打开 `http://localhost:3000`。容器使用独立的数据卷保存上传文件和审阅记录。

也可以用 Python 3.12 启动：

```bash
python -m pip install -r requirements.txt
python scripts/prepare_demo.py
python server.py
```

浏览器打开同一地址。macOS / Linux 执行 `sh 启动工作台.sh`，Windows 执行 `启动工作台.cmd`，启动脚本会在需要时生成样例并安装依赖。

## 公开托管与数据位置

GitHub Pages 版在浏览器的独立进程里运行 Python 求解和校验。导入的 Excel、计算结果和审阅记录保存在当前浏览器，页面只从托管站点下载应用、引擎和合成样例。浏览器存储之间独立，审阅结果通过 CSV 或 JSON 导出分享。

在公开 GitHub 仓库的 Pages 设置中选择 **GitHub Actions**，推送 `main` 后由 `Deploy public workbench` 发布。网页路径支持仓库子路径。首屏提供原题导入入口，演示样例从导入面板按需打开。首次导入会按需下载约 30 MB 的计算组件。部署产物不含赛方原始资料或本机历史记录。

已用 Chromium 在仓库子路径下验证 3D、导入、浏览器内求解、对比、确认、刷新恢复及导出。原始题包在本机复跑得到 2,034 张全部满配，配货明细 SHA-256 与封版一致。

```bash
python -m pip install -r engine/requirements.txt
python scripts/prepare_demo.py
python scripts/prepare_pages.py
python -m http.server 3000 --directory _site
```

需要集中保存上传文件或审阅状态时，可同时部署完整的容器版。 `Build and verify workbench` 会在推送后检查核心接口。在 `main` 手动运行该工作流可额外发布 GitHub Container Registry 镜像。


## 许可与商业使用

项目自有代码采用 [PolyForm Noncommercial 1.0.0](LICENSE)。商业使用须取得单独书面授权，详见 [商业授权说明](COMMERCIAL-LICENSING.md) 和 [版权声明](NOTICE)。
