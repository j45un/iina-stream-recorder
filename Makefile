# Live Recorder — 开发命令
#
#   make dev        在 build/dev 拼出开发插件目录并挂进 IINA
#   make undev      从 IINA 移除开发软链
#   make test       语法检查 + 逻辑自测
#   make pack       打包成 build/LiveRecorder-<version>.iinaplgz（含自测门禁与包校验）
#   make pack VERSION=1.0.1   先改版本号（ghVersion 自增）再打包
#   make verify     只校验已有的包
#   make check-version  发版前自查：ghVersion / version 相对上一个 tag 是否递增
#   make clean      清掉 build/（dev 软链会悬空，重新 make dev 即可）

VERSION ?=

.PHONY: dev undev test pack verify check-version clean

dev:
	@./scripts/dev.sh link

undev:
	@./scripts/dev.sh unlink

test:
	@node --check main.js
	@node tests/simulate.js

pack:
	@./packaging/pack.sh $(VERSION)

verify:
	@./packaging/verify-package.sh $$(ls -t build/LiveRecorder-*.iinaplgz | head -1)

check-version:
	@prev=$$(git tag -l 'v*' --sort=-v:refname | head -1); \
	if [ -z "$$prev" ]; then echo "没有 tag，跳过"; exit 0; fi; \
	tmp=$$(mktemp "$${TMPDIR:-/tmp}/iina-prev-info.XXXXXX"); \
	git show "$$prev:Info.json" > "$$tmp"; \
	echo "比对 $$prev → 工作区"; \
	node packaging/check-version.mjs "$$tmp" Info.json; \
	status=$$?; rm -f "$$tmp"; exit $$status

clean:
	@rm -rf build
	@echo "clean: removed build/（dev 软链会变成悬空，重新 make dev 即可）"
