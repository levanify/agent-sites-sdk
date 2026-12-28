# Required

variable "image" {
  description = "Container image with tag or digest, for example 123456789012.dkr.ecr.eu-west-1.amazonaws.com/agent-sites:0.1.0."
  type        = string
}

variable "app_host" {
  description = "Host of the console, API and MCP endpoint, for example sites.example.com."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.app_host))
    error_message = "Give only a lowercase host name, with no https:// and no path."
  }
}

variable "sites_host" {
  description = "Sites are served from {name}.{sites_host}. Use a separate domain, for example example-sites.com."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.sites_host))
    error_message = "Give only a lowercase host name, with no https://, no path and no *."
  }

  validation {
    condition     = var.app_host != var.sites_host && !endswith(var.app_host, ".${var.sites_host}")
    error_message = "sites_host must not be the same as, or a parent of, app_host. The server refuses to start, because a site could then act as the console."
  }
}

variable "vpc_id" {
  description = "Network to run in."
  type        = string
}

variable "load_balancer_subnet_ids" {
  description = "Two or more subnets in different zones for the load balancer: public ones, or private ones when internal is true."
  type        = list(string)

  validation {
    condition     = length(var.load_balancer_subnet_ids) >= 2
    error_message = "The load balancer needs subnets in at least two zones."
  }
}

variable "private_subnet_ids" {
  description = "Two or more subnets in different zones for the containers and the database. They need a route out (NAT gateway) to reach S3, Secrets Manager, your registry, your sign-in provider and the sources your sites fetch."
  type        = list(string)

  validation {
    condition     = length(var.private_subnet_ids) >= 2
    error_message = "The database needs subnets in at least two zones."
  }
}

# Optional

variable "name" {
  description = "Prefix for every resource."
  type        = string
  default     = "agent-sites"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name))
    error_message = "Use 3 to 20 lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "internal" {
  description = "Put the load balancer on the private network only. Agents that run in a vendor's cloud, such as claude.ai and ChatGPT, cannot reach it then."
  type        = bool
  default     = false
}

variable "allowed_cidrs" {
  description = "IPv4 ranges that may reach the load balancer."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "assign_public_ip" {
  description = "Give containers a public address, for a network with no NAT gateway (such as the default VPC). Nothing but the load balancer can connect to them either way."
  type        = bool
  default     = false
}

variable "oidc" {
  description = "Company sign-in. Put the client secret in Secrets Manager yourself and give its ARN, so it never passes through this module."
  type = object({
    issuer            = string
    client_id         = string
    client_secret_arn = string
    label             = optional(string)
    allowed_domains   = optional(list(string), [])
  })
  default = null
}

variable "agent_access" {
  description = "People, organizations and sharing from Agent Access, instead of oidc. Put its secret in Secrets Manager yourself and give its ARN, so it never passes through this module."
  type = object({
    url        = string
    id         = string
    secret_arn = string
  })
  default = null
}

variable "kms_key_arn" {
  description = "Your own KMS key for the bucket, database, secrets and logs. Default: keys managed by AWS. See the README for the policy the key needs."
  type        = string
  default     = null
}

variable "tasks" {
  description = "Number of containers. Two or more survive the loss of one and are safe: work is claimed with leases in the database."
  type        = number
  default     = 2
}

variable "task_cpu" {
  description = "CPU units per container. 1024 is one core."
  type        = number
  default     = 512
}

variable "task_memory" {
  description = "Memory per container in MB. A site can be 100 MB and is unpacked in memory, so do not go below 2048."
  type        = number
  default     = 2048
}

variable "cpu_architecture" {
  description = "Architecture the image was built for: X86_64 or ARM64."
  type        = string
  default     = "X86_64"

  validation {
    condition     = contains(["X86_64", "ARM64"], var.cpu_architecture)
    error_message = "Use X86_64 or ARM64."
  }
}

variable "database_instance_class" {
  description = "RDS instance size."
  type        = string
  default     = "db.t4g.small"
}

variable "database_multi_az" {
  description = "Keep a standby database in a second zone. Doubles the cost of the database."
  type        = bool
  default     = false
}

variable "backup_retention_days" {
  description = "Days of point-in-time database backups, 1 to 35. Deleted files are kept as long, so a restored database finds them."
  type        = number
  default     = 14
}

variable "log_retention_days" {
  description = "Days to keep container logs."
  type        = number
  default     = 30
}
