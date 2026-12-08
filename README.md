# 航空货运配载工作台

独立项目。工作台包含 Excel 导入、Python 配载求解、3D 集货区、同轮方案对比、人工选案及 CSV / JSON 导出。自带合成样例，真实 Excel 可在运行后上传。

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

## GitHub 持续交付

推送到 `main` 后，`Build and verify workbench` 会构建容器，实测导入、求解、对比、确认和导出，再发布 GitHub Container Registry 镜像。合成样例由构建过程生成，仓库中不需要保存原始 Excel 或任何本地运行记录。

完整工作台需要 Python 后端和持久化存储。GitHub 承载源代码和镜像，访问地址由实际运行容器的内网服务器或云端容器服务提供。绑定目录 `/var/lib/air-cargo` 用于持久化。默认 Compose 仅监听本机，团队访问可在部署端接已有的私有网络或身份验证。GitHub Pages 仅提供静态资源托管，不能执行该 Python 求解服务。
