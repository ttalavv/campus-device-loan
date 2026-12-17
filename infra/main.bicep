// =============================================================================
// Campus Device Loan System - Infrastructure as Code (one environment)
// Deploy once per environment (test / staging / prod) into its own resource group:
//   $env:AUTH0_M2M_CLIENT_SECRET = '<secret>'
//   az deployment group create -g rg-cdl-test -p infra/env/test.bicepparam
// =============================================================================

targetScope = 'resourceGroup'

@description('Environment name: test, staging or prod')
@allowed(['test', 'staging', 'prod'])
param environmentName string

@description('Region for compute, data and monitoring')
param location string = resourceGroup().location

@description('Region for Cosmos DB - can differ when a region is out of Cosmos capacity')
param cosmosLocation string = location

@description('Short prefix used in resource names')
@maxLength(8)
param prefix string = 'cdl'

@description('Auth0 tenant domain, e.g. my-tenant.eu.auth0.com')
param auth0Domain string

@description('Auth0 API identifier (JWT audience)')
param auth0Audience string = 'https://cdl-api'

@description('Auth0 M2M application client id used by the Loans service')
param auth0M2mClientId string

@secure()
@description('Auth0 M2M client secret used by the Loans service (never committed - passed at deploy time)')
param auth0M2mClientSecret string

@description('Email address that receives monitoring alerts')
param alertEmail string

@description('Maximum number of instances per Function App (cost guard-rail for consumption scale-out)')
param maxScaleOutInstances int = 10

@description('Email provider for notifications: acs = real emails through Azure Communication Services (provisioned here), mock = no delivery')
@allowed(['acs', 'mock'])
param emailProvider string = 'acs'

@description('Data location for Azure Communication Services (must be the same for the email service and the communication service)')
param emailDataLocation string = 'Europe'

var suffix = uniqueString(resourceGroup().id)
var baseName = '${prefix}-${environmentName}'
var tags = {
  application: 'campus-device-loan'
  environment: environmentName
  managedBy: 'bicep'
}

// ----------------------------------------------------------------------------- Monitoring
resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'log-${baseName}-${suffix}'
  location: location
  tags: tags
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${baseName}-${suffix}'
  location: location
  kind: 'web'
  tags: tags
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id
  }
}

// ----------------------------------------------------------------------------- Storage (Functions runtime + notification queue)
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take(toLower('st${prefix}${environmentName}${suffix}'), 24)
  location: location
  tags: tags
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
  }
}

var storageConnection = 'DefaultEndpointsProtocol=https;AccountName=${storage.name};EndpointSuffix=${environment().suffixes.storage};AccountKey=${storage.listKeys().keys[0].value}'

// ----------------------------------------------------------------------------- Cosmos DB (serverless, NoSQL API)
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-05-15' = {
  name: 'cosmos-${baseName}-${take(cosmosLocation, 6)}-${suffix}'
  location: cosmosLocation
  tags: tags
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    consistencyPolicy: { defaultConsistencyLevel: 'Session' }
    locations: [{ locationName: cosmosLocation, failoverPriority: 0, isZoneRedundant: false }]
    capabilities: [{ name: 'EnableServerless' }]
    minimalTlsVersion: 'Tls12'
    disableLocalAuth: false // keys kept only for the seed script; the apps use managed identity (RBAC)
  }
}

resource catalogueDb 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-05-15' = {
  parent: cosmos
  name: 'catalogue'
  properties: { resource: { id: 'catalogue' } }
}

resource devicesContainer 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = {
  parent: catalogueDb
  name: 'devices'
  properties: {
    resource: {
      id: 'devices'
      partitionKey: { paths: ['/modelId'], kind: 'Hash' }
      defaultTtl: -1 // TTL enabled per item (reservation locks expire), off for everything else
    }
  }
}

resource loansDb 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-05-15' = {
  parent: cosmos
  name: 'loans'
  properties: { resource: { id: 'loans' } }
}

var loansContainers = [
  { name: 'loans', pk: '/id' }
  { name: 'subscriptions', pk: '/modelId' }
  { name: 'notifications', pk: '/userId' }
]

resource loansDbContainers 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-05-15' = [
  for c in loansContainers: {
    parent: loansDb
    name: c.name
    properties: {
      resource: {
        id: c.name
        partitionKey: { paths: [c.pk], kind: 'Hash' }
      }
    }
  }
]

// ----------------------------------------------------------------------------- Frontend (Storage static website, HTTPS)
// Azure Static Web Apps is not offered in the regions this subscription allows,
// so the SPA is hosted as a static website on its own storage account.
// (The static-website feature itself is switched on by infra/deploy.sh - it is a data-plane setting.)
resource webStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: take(toLower('stweb${prefix}${environmentName}${suffix}'), 24)
  location: location
  tags: union(tags, { service: 'frontend' })
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
  }
}

var frontendUrl = replace(webStorage.properties.primaryEndpoints.web, '.net/', '.net')
var allowedOrigins = [
  frontendUrl
  'http://localhost:5173'
]

// ----------------------------------------------------------------------------- Serverless compute (Functions consumption plan)
resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: 'plan-${baseName}-${suffix}'
  location: location
  tags: tags
  sku: { name: 'Y1', tier: 'Dynamic' }
  properties: {}
}

var commonSettings = [
  { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }
  { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }
  { name: 'WEBSITE_NODE_DEFAULT_VERSION', value: '~20' }
  { name: 'AzureWebJobsStorage', value: storageConnection }
  { name: 'WEBSITE_CONTENTAZUREFILECONNECTIONSTRING', value: storageConnection }
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
  { name: 'APP_ENV', value: environmentName }
  { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
  { name: 'AUTH0_DOMAIN', value: auth0Domain }
  { name: 'AUTH0_AUDIENCE', value: auth0Audience }
]

var siteConfigBase = {
  minTlsVersion: '1.2'
  ftpsState: 'Disabled'
  http20Enabled: true
  functionAppScaleLimit: maxScaleOutInstances
  cors: { allowedOrigins: allowedOrigins, supportCredentials: false }
}

resource catalogueApp 'Microsoft.Web/sites@2023-12-01' = {
  name: 'func-${baseName}-catalogue-${suffix}'
  location: location
  tags: union(tags, { service: 'catalogue' })
  kind: 'functionapp'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: union(siteConfigBase, {
      appSettings: concat(commonSettings, [
        { name: 'WEBSITE_CONTENTSHARE', value: toLower('${baseName}-catalogue') }
        { name: 'COSMOS_DATABASE', value: 'catalogue' }
        { name: 'COSMOS_DEVICES_CONTAINER', value: 'devices' }
      ])
    })
  }
}

// ----------------------------------------------------------------------------- Email (Azure Communication Services)
// Real email delivery for collection / return confirmations and waitlist
// notifications. An Azure-managed domain gives a ready sender address
// (DoNotReply@<guid>.azurecomm.net) without owning or verifying a domain.
var useAcs = emailProvider == 'acs'

resource emailService 'Microsoft.Communication/emailServices@2023-04-01' = if (useAcs) {
  name: 'email-${baseName}-${suffix}'
  location: 'global'
  tags: tags
  properties: { dataLocation: emailDataLocation }
}

resource emailDomain 'Microsoft.Communication/emailServices/domains@2023-04-01' = if (useAcs) {
  parent: emailService
  name: 'AzureManagedDomain'
  location: 'global'
  tags: tags
  properties: {
    domainManagement: 'AzureManaged'
    userEngagementTracking: 'Disabled'
  }
}

resource communication 'Microsoft.Communication/communicationServices@2023-04-01' = if (useAcs) {
  name: 'acs-${baseName}-${suffix}'
  location: 'global'
  tags: tags
  properties: {
    dataLocation: emailDataLocation
    linkedDomains: [emailDomain.id]
  }
}

var emailSettings = useAcs
  ? [
      { name: 'EMAIL_PROVIDER', value: 'acs' }
      { name: 'ACS_CONNECTION_STRING', value: communication!.listKeys().primaryConnectionString }
      { name: 'EMAIL_SENDER_ADDRESS', value: 'DoNotReply@${emailDomain!.properties.mailFromSenderDomain}' }
    ]
  : [
      { name: 'EMAIL_PROVIDER', value: 'mock' }
    ]

resource loansApp 'Microsoft.Web/sites@2023-12-01' = {
  name: 'func-${baseName}-loans-${suffix}'
  location: location
  tags: union(tags, { service: 'loans' })
  kind: 'functionapp'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: union(siteConfigBase, {
      appSettings: concat(commonSettings, [
        { name: 'WEBSITE_CONTENTSHARE', value: toLower('${baseName}-loans') }
        { name: 'COSMOS_DATABASE', value: 'loans' }
        { name: 'CATALOGUE_BASE_URL', value: 'https://${catalogueApp.properties.defaultHostName}' }
        { name: 'AUTH0_M2M_CLIENT_ID', value: auth0M2mClientId }
        { name: 'AUTH0_M2M_CLIENT_SECRET', value: auth0M2mClientSecret }
        { name: 'NOTIFICATIONS_QUEUE', value: 'notifications' }
      ], emailSettings)
    })
  }
}

// Publish-profile deployments from GitHub Actions need SCM basic auth enabled.
resource catalogueScm 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2023-12-01' = {
  parent: catalogueApp
  name: 'scm'
  properties: { allow: true }
}

resource loansScm 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2023-12-01' = {
  parent: loansApp
  name: 'scm'
  properties: { allow: true }
}

// ----------------------------------------------------------------------------- RBAC: each Function App's managed identity -> Cosmos data plane
// Built-in "Cosmos DB Built-in Data Contributor" role. No database keys in app settings.
var cosmosDataContributor = '${cosmos.id}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002'

resource catalogueCosmosRole 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-05-15' = {
  parent: cosmos
  name: guid(cosmos.id, catalogueApp.id, 'data-contributor')
  properties: {
    roleDefinitionId: cosmosDataContributor
    principalId: catalogueApp.identity.principalId
    scope: '${cosmos.id}/dbs/catalogue' // least privilege: only its own database
  }
}

resource loansCosmosRole 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments@2024-05-15' = {
  parent: cosmos
  name: guid(cosmos.id, loansApp.id, 'data-contributor')
  properties: {
    roleDefinitionId: cosmosDataContributor
    principalId: loansApp.identity.principalId
    scope: '${cosmos.id}/dbs/loans'
  }
}

// ----------------------------------------------------------------------------- Alerts
resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-${baseName}'
  location: 'global'
  tags: tags
  properties: {
    groupShortName: take('cdl${environmentName}', 12)
    enabled: true
    emailReceivers: [{ name: 'owner', emailAddress: alertEmail, useCommonAlertSchema: true }]
  }
}

// Alert 1: spike in failed requests (5xx) across both services
resource failedRequestsAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-${baseName}-failed-requests'
  location: 'global'
  tags: tags
  properties: {
    description: 'More than 5 failed requests in 5 minutes'
    severity: 2
    enabled: true
    scopes: [appInsights.id]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'failedRequests'
          metricNamespace: 'microsoft.insights/components'
          metricName: 'requests/failed'
          operator: 'GreaterThan'
          threshold: 5
          timeAggregation: 'Count'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [{ actionGroupId: actionGroup.id }]
  }
}

// Alert 2: slow responses (average server response time)
resource slowRequestsAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-${baseName}-slow-requests'
  location: 'global'
  tags: tags
  properties: {
    description: 'Average server response time above 2 seconds over 5 minutes'
    severity: 3
    enabled: true
    scopes: [appInsights.id]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'slowRequests'
          metricNamespace: 'microsoft.insights/components'
          metricName: 'requests/duration'
          operator: 'GreaterThan'
          threshold: 2000
          timeAggregation: 'Average'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [{ actionGroupId: actionGroup.id }]
  }
}

// Alert 3: notification job failures (log-based, from our structured logs)
resource notificationFailuresAlert 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = {
  name: 'alert-${baseName}-notification-failures'
  location: location
  tags: tags
  properties: {
    description: 'Notification job failed (structured log event notification_failed)'
    severity: 2
    enabled: true
    scopes: [appInsights.id]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT5M'
    criteria: {
      allOf: [
        {
          query: 'traces | where message has "notification_failed"'
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
        }
      ]
    }
    actions: { actionGroups: [actionGroup.id] }
  }
}

// ----------------------------------------------------------------------------- Outputs (used to configure GitHub environments)
output catalogueAppName string = catalogueApp.name
output loansAppName string = loansApp.name
output catalogueUrl string = 'https://${catalogueApp.properties.defaultHostName}'
output loansUrl string = 'https://${loansApp.properties.defaultHostName}'
output frontendUrl string = frontendUrl
output webStorageAccountName string = webStorage.name
output cosmosEndpoint string = cosmos.properties.documentEndpoint
output cosmosAccountName string = cosmos.name
output appInsightsName string = appInsights.name
output emailSenderAddress string = useAcs ? 'DoNotReply@${emailDomain!.properties.mailFromSenderDomain}' : 'mock'
