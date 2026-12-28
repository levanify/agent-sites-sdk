# Runs without an AWS account: every AWS answer is made up, so this checks what the module asks for,
# not that AWS accepts it.
mock_provider "aws" {
  mock_data "aws_region" {
    defaults = { region = "eu-west-1" }
  }

  mock_resource "aws_s3_bucket" {
    defaults = { id = "agent-sites-files", arn = "arn:aws:s3:::agent-sites-files" }
  }

  mock_resource "aws_iam_role" {
    defaults = { id = "role", arn = "arn:aws:iam::123456789012:role/role" }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-west-1:123456789012:log-group:/agent-sites/server" }
  }

  mock_resource "aws_secretsmanager_secret" {
    defaults = {
      id  = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:generated"
      arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:generated"
    }
  }

  mock_resource "aws_secretsmanager_secret_version" {
    defaults = { secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:generated" }
  }

  mock_resource "aws_db_instance" {
    defaults = { endpoint = "db.example.eu-west-1.rds.amazonaws.com:5432" }
  }

  mock_resource "aws_acm_certificate" {
    defaults = { arn = "arn:aws:acm:eu-west-1:123456789012:certificate/one" }
  }

  mock_resource "aws_lb" {
    defaults = {
      arn      = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:loadbalancer/app/agent-sites/1"
      dns_name = "agent-sites-1.eu-west-1.elb.amazonaws.com"
    }
  }

  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/agent-sites/1" }
  }

  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:eu-west-1:123456789012:task-definition/agent-sites:1" }
  }
}

mock_provider "random" {}

variables {
  image                    = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/agent-sites:0.1.0"
  app_host                 = "sites.example.com"
  sites_host               = "example-sites.com"
  vpc_id                   = "vpc-1"
  load_balancer_subnet_ids = ["subnet-a", "subnet-b"]
  private_subnet_ids       = ["subnet-c", "subnet-d"]
}

run "defaults" {
  assert {
    condition = { for item in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : item.name => item.value } == {
      APP_ORIGIN   = "https://sites.example.com"
      SITES_HOST   = "example-sites.com"
      PORT         = "8080"
      TRUST_PROXY  = "1"
      DATABASE_URL = "postgres://agent_sites@db.example.eu-west-1.rds.amazonaws.com:5432/agent_sites?sslmode=verify-full"
      BLOBS        = "s3"
      S3_BUCKET    = "agent-sites-files"
      S3_REGION    = "eu-west-1"
    }
    error_message = "The container's settings changed, or a secret is among them."
  }

  assert {
    condition     = toset([for item in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets : item.name]) == toset(["MASTER_KEY", "OWNER_KEY", "PGPASSWORD"])
    error_message = "MASTER_KEY, OWNER_KEY and PGPASSWORD must come from Secrets Manager."
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.task.policy).Statement == [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = "arn:aws:s3:::agent-sites-files/*" },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = "arn:aws:s3:::agent-sites-files" },
    ]
    error_message = "The server may use its own bucket and nothing else."
  }

  assert {
    condition     = aws_acm_certificate.this.domain_name == "sites.example.com" && aws_acm_certificate.this.subject_alternative_names == toset(["*.example-sites.com"])
    error_message = "The certificate must cover the console and every site."
  }

  assert {
    condition     = !aws_db_instance.this.publicly_accessible && aws_db_instance.this.storage_encrypted && aws_db_instance.this.deletion_protection && aws_db_instance.this.skip_final_snapshot != true
    error_message = "The database must be private, encrypted and hard to delete."
  }

  assert {
    condition     = alltrue([aws_s3_bucket_public_access_block.this.block_public_acls, aws_s3_bucket_public_access_block.this.block_public_policy, aws_s3_bucket_public_access_block.this.ignore_public_acls, aws_s3_bucket_public_access_block.this.restrict_public_buckets])
    error_message = "The bucket must be private."
  }

  assert {
    condition     = aws_ecs_service.this.desired_count == 2 && !aws_ecs_service.this.network_configuration[0].assign_public_ip && !aws_lb.this.internal
    error_message = "Defaults: two private containers behind a public load balancer."
  }

  assert {
    condition     = aws_lb.this.idle_timeout == 240
    error_message = "A slow import must not be cut off, and the server's own idle timeout must stay longer."
  }

  assert {
    condition     = [for record in output.dns_records : record.name] == ["sites.example.com", "*.example-sites.com"]
    error_message = "DNS records are needed for the console and for all sites."
  }
}

run "company_settings" {
  variables {
    internal      = true
    allowed_cidrs = ["10.0.0.0/8"]
    kms_key_arn   = "arn:aws:kms:eu-west-1:123456789012:key/one"
    oidc = {
      issuer            = "https://login.example.com"
      client_id         = "client"
      client_secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:oidc"
      label             = "Example"
      allowed_domains   = ["example.com", "example.org"]
    }
  }

  assert {
    condition     = aws_lb.this.internal && toset([for rule in aws_vpc_security_group_ingress_rule.load_balancer : rule.cidr_ipv4]) == toset(["10.0.0.0/8"])
    error_message = "Only the company network may reach the load balancer."
  }

  assert {
    condition = alltrue([
      aws_db_instance.this.kms_key_id == var.kms_key_arn,
      aws_cloudwatch_log_group.this.kms_key_id == var.kms_key_arn,
      alltrue([for secret in aws_secretsmanager_secret.this : secret.kms_key_id == var.kms_key_arn]),
      one(one(aws_s3_bucket_server_side_encryption_configuration.this.rule).apply_server_side_encryption_by_default).kms_master_key_id == var.kms_key_arn,
    ])
    error_message = "The customer's key must be used everywhere."
  }

  assert {
    condition     = contains([for statement in jsondecode(aws_iam_role_policy.task.policy).Statement : statement.Resource], var.kms_key_arn)
    error_message = "The server needs the key to read its bucket."
  }

  assert {
    condition = {
      for item in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : item.name => item.value if startswith(item.name, "OIDC_")
      } == {
      OIDC_ISSUER          = "https://login.example.com"
      OIDC_CLIENT_ID       = "client"
      OIDC_LABEL           = "Example"
      OIDC_ALLOWED_DOMAINS = "example.com,example.org"
    }
    error_message = "Sign-in settings must reach the container, without the secret."
  }

  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "OIDC_CLIENT_SECRET", valueFrom = var.oidc.client_secret_arn })
    error_message = "The sign-in secret must come from Secrets Manager."
  }
}

run "agent_access" {
  command = plan

  variables {
    agent_access = {
      url        = "https://access.example.com"
      id         = "sites"
      secret_arn = "arn:aws:secretsmanager:eu-west-1:123456789012:secret:access"
    }
  }

  assert {
    condition = {
      for item in jsondecode(aws_ecs_task_definition.this.container_definitions)[0].environment : item.name => item.value if startswith(item.name, "AGENT_ACCESS_")
      } == {
      AGENT_ACCESS_URL = "https://access.example.com"
      AGENT_ACCESS_ID  = "sites"
    }
    error_message = "The settings must reach the container, without the secret."
  }

  assert {
    condition     = contains(jsondecode(aws_ecs_task_definition.this.container_definitions)[0].secrets, { name = "AGENT_ACCESS_SECRET", valueFrom = var.agent_access.secret_arn })
    error_message = "The secret must come from Secrets Manager."
  }
}

run "rejects_sites_on_the_console_domain" {
  command = plan

  variables {
    app_host   = "console.example.com"
    sites_host = "example.com"
  }

  expect_failures = [var.sites_host]
}
