locals {
  port = 8080

  generated_secrets = {
    master-key        = "Encrypts the secrets of sites and signs sessions. Back it up: it cannot be replaced."
    owner-key         = "Signs its holder in as the owner of the server."
    database-password = "Password of the database user agent_sites."
  }

  environment = merge(
    {
      APP_ORIGIN   = "https://${var.app_host}"
      SITES_HOST   = var.sites_host
      PORT         = tostring(local.port)
      TRUST_PROXY  = "1"
      DATABASE_URL = "postgres://${aws_db_instance.this.username}@${aws_db_instance.this.endpoint}/${aws_db_instance.this.db_name}?sslmode=verify-full"
      BLOBS        = "s3"
      S3_BUCKET    = aws_s3_bucket.this.id
      S3_REGION    = data.aws_region.current.region
    },
    var.oidc == null ? {} : { OIDC_ISSUER = var.oidc.issuer, OIDC_CLIENT_ID = var.oidc.client_id },
    try(var.oidc.label, null) == null ? {} : { OIDC_LABEL = var.oidc.label },
    length(try(var.oidc.allowed_domains, [])) == 0 ? {} : { OIDC_ALLOWED_DOMAINS = join(",", var.oidc.allowed_domains) },
    var.agent_access == null ? {} : { AGENT_ACCESS_URL = var.agent_access.url, AGENT_ACCESS_ID = var.agent_access.id },
  )

  secrets = merge(
    {
      MASTER_KEY = aws_secretsmanager_secret_version.this["master-key"].secret_arn
      OWNER_KEY  = aws_secretsmanager_secret_version.this["owner-key"].secret_arn
      PGPASSWORD = aws_secretsmanager_secret_version.this["database-password"].secret_arn
    },
    var.oidc == null ? {} : { OIDC_CLIENT_SECRET = var.oidc.client_secret_arn },
    var.agent_access == null ? {} : { AGENT_ACCESS_SECRET = var.agent_access.secret_arn },
  )
}

data "aws_region" "current" {}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/${var.name}/server"
  retention_in_days = var.log_retention_days
  kms_key_id        = var.kms_key_arn
}

resource "aws_ecs_cluster" "this" {
  name = var.name
}

resource "aws_ecs_task_definition" "this" {
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([{
    name      = "server"
    image     = var.image
    essential = true
    # Nothing is stored in the container.
    readonlyRootFilesystem = true
    portMappings           = [{ containerPort = local.port, protocol = "tcp" }]
    environment            = [for name, value in local.environment : { name = name, value = value }]
    secrets                = [for name, arn in local.secrets : { name = name, valueFrom = arn }]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.this.name
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = "server"
      }
    }
  }])

  depends_on = [aws_iam_role_policy.execution, aws_iam_role_policy.task]
}

resource "aws_ecs_service" "this" {
  name                              = var.name
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.this.arn
  desired_count                     = var.tasks
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 60

  # A version that never becomes healthy is rolled back, and the old containers keep serving.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = var.assign_public_ip
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.this.arn
    container_name   = "server"
    container_port   = local.port
  }

  depends_on = [aws_lb_listener.https]
}
