# Secret Wars: Battleworld — developer tasks
#
# Every target fails loudly. Nothing here appends `|| true`.

SHELL := /bin/bash
.DEFAULT_GOAL := help

FRONTEND := frontend
BACKEND  := backend
COMPOSE  := docker compose

.PHONY: help install hooks lint lint-frontend lint-backend format typecheck test \
        contract-check parity \
        test-frontend test-backend build build-frontend build-backend \
        docker-build up down logs ps migrate clean

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

## --- Setup -----------------------------------------------------------------

install: hooks ## Install frontend and backend dependencies
	cd $(FRONTEND) && npm ci
	cd $(BACKEND) && uv sync --frozen --all-extras --dev

hooks: ## Point git at .githooks and make them executable
	git config core.hooksPath .githooks
	chmod +x .githooks/pre-push .githooks/commit-msg

## --- Quality ---------------------------------------------------------------

lint: lint-frontend lint-backend ## Lint everything

lint-frontend: ## ESLint (flat config, zero warnings allowed)
	cd $(FRONTEND) && npm run lint

lint-backend: ## Ruff lint + format check
	cd $(BACKEND) && uv run ruff check .
	cd $(BACKEND) && uv run ruff format --check .

format: ## Auto-format backend sources
	cd $(BACKEND) && uv run ruff format .

typecheck: ## TypeScript and mypy
	cd $(FRONTEND) && npm run typecheck
	cd $(BACKEND) && uv run mypy app tests

test: test-frontend test-backend ## Run all tests

test-frontend: ## Vitest with coverage thresholds
	cd $(FRONTEND) && npm run test:ci

test-backend: ## Pytest with coverage threshold
	cd $(BACKEND) && uv run pytest --cov=app --cov-report=term-missing --cov-fail-under=80

contract-check: ## Validate contracts/game_rules.v1.json against its schema
	cd $(BACKEND) && uv run python ../scripts/contract_check.py

parity: ## Regenerate parity vectors and fail on drift
	@set -e; \
	before="$$(sha256sum contracts/parity_vectors.json contracts/rt_parity_vectors.json)"; \
	(cd $(BACKEND) && uv run python ../scripts/gen_parity_vectors.py); \
	(cd $(BACKEND) && uv run python ../scripts/gen_rt_parity.py); \
	after="$$(sha256sum contracts/parity_vectors.json contracts/rt_parity_vectors.json)"; \
	test "$$before" = "$$after" || { echo "parity vectors drifted"; exit 1; }

## --- Build -----------------------------------------------------------------

build: build-frontend build-backend ## Build production bundles

build-frontend: ## Vite production build
	cd $(FRONTEND) && npm run build

build-backend: ## Byte-compile check (no wheel publish)
	cd $(BACKEND) && uv run python -m compileall -q app

## --- Containers ------------------------------------------------------------

docker-build: ## Build both images
	$(COMPOSE) build

up: ## Start the full stack (web + api + postgres + redis)
	$(COMPOSE) up -d --build --wait

down: ## Stop the stack and keep volumes
	$(COMPOSE) down

logs: ## Follow all container logs
	$(COMPOSE) logs -f

ps: ## Show container status
	$(COMPOSE) ps

migrate: ## Apply Alembic migrations
	$(COMPOSE) run --rm migrate

clean: ## Remove build output and caches (never touches volumes)
	rm -rf $(FRONTEND)/dist $(FRONTEND)/coverage $(FRONTEND)/node_modules/.vite
	rm -rf $(BACKEND)/.pytest_cache $(BACKEND)/.mypy_cache $(BACKEND)/.ruff_cache $(BACKEND)/.coverage
