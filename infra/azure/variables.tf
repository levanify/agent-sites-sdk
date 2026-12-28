# Required

variable "image" {
  description = "Container image with tag or digest, for example example.azurecr.io/agent-sites:0.1.0. It must be built for linux/amd64."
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

variable "location" {
  description = "Azure region, for example southeastasia."
  type        = string
}

# Second step, after the first apply

variable "certificate_name" {
  description = "Name of the certificate you imported into the key vault this module makes. It must cover app_host and *.sites_host. Leave empty for the first apply; the server is not reachable on its own addresses until it is set."
  type        = string
  default     = null
}

variable "oidc" {
  description = "Company sign-in. Put the client secret in the key vault this module makes, then give its name there."
  type = object({
    issuer             = string
    client_id          = string
    client_secret_name = string
    label              = optional(string)
    allowed_domains    = optional(list(string), [])
  })
  default = null
}

variable "agent_access" {
  description = "People, organizations and sharing from Agent Access, instead of oidc. Put its secret in the key vault this module makes, then give its name there."
  type = object({
    url         = string
    id          = string
    secret_name = string
  })
  default = null
}

# Optional

variable "name" {
  description = "Prefix for every resource."
  type        = string
  default     = "agent-sites"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,14}[a-z0-9]$", var.name)) && !strcontains(var.name, "--")
    error_message = "Use 3 to 16 lowercase letters, digits and single hyphens, starting with a letter."
  }
}

variable "container_registry_id" {
  description = "Resource id of the Azure Container Registry that holds the image. Leave empty for a public image."
  type        = string
  default     = null
}

variable "internal" {
  description = "Make the server reachable only from this module's network and networks peered with it. Agents that run in a vendor's cloud, such as claude.ai and ChatGPT, cannot reach it then."
  type        = bool
  default     = false
}

variable "allowed_cidrs" {
  description = "IPv4 ranges that may reach the server. Empty means any."
  type        = list(string)
  default     = []
}

variable "network_cidr" {
  description = "Address range of the network this module makes, a /24 or larger. Pick one that does not overlap networks you will peer with it."
  type        = string
  default     = "10.80.0.0/24"
}

variable "replicas" {
  description = "Number of containers. Two or more survive the loss of one and are safe: work is claimed with leases in the database."
  type        = number
  default     = 2
}

variable "cpu" {
  description = "Cores per container: 0.25 to 4 in steps of 0.25. Memory is twice this in GB. A site can be 100 MB and is unpacked in memory, so do not go below 1."
  type        = number
  default     = 1
}

variable "database_sku" {
  description = "PostgreSQL Flexible Server size. The default is enough to start with; it allows about 35 connections and each container uses up to 10, so take a larger one for more than two."
  type        = string
  default     = "B_Standard_B1ms"
}

variable "storage_replication" {
  description = "Copies of the stored files: LRS keeps them in one data centre, ZRS across zones where the region has them."
  type        = string
  default     = "LRS"
}

variable "backup_retention_days" {
  description = "Days of point-in-time database backups, 7 to 35. Deleted files are kept as long, so a restored database finds them."
  type        = number
  default     = 14
}

variable "log_retention_days" {
  description = "Days to keep container logs, 30 or more."
  type        = number
  default     = 30
}
