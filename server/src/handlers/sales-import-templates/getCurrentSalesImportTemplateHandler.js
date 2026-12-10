import {BaseRequestHandler} from "../../framework/api/BaseRequestHandler.js";
import {ApplicationError} from "../../framework/errors/ApplicationError.js";
import {requireSalesActor} from "../../modules/sales/salesAuthorization.js";
import {SALES_CSV_COLUMNS,buildSalesImportTemplate} from "../../modules/sales/salesCsv.js";
import {EMPTY,salesActorClaims} from "../sales/salesSchemas.js";
import defaults from "../../../config/sales.js";

async function requireImportTemplateAccess(database, req) {
  await database.withTransaction(async tx => {
    const actor = await requireSalesActor(tx,salesActorClaims(req),"sales.import");
    if(!actor.permissions.includes("sales.view"))throw new ApplicationError("Sales view permission is required",{code:"FORBIDDEN",statusCode:403});
  });
}


export class GetCurrentSalesImportTemplateHandler extends BaseRequestHandler {
  static handlerName="getCurrentSalesImportTemplate";
  static api={method:"GET",path:"/api/v1/sales-import-templates/current",description:"下載Sales CSV1.0模板；範例需換成有效客戶、倉庫、SKU及受控渠道。",
    authorizationPolicies:[{name:"hasPermission",options:{permissions:["sales.view","sales.import"]}}],download:{enabled:true},
    requestSchema:{params:EMPTY,query:EMPTY,body:EMPTY},responseSchema:{200:{type:"object",additionalProperties:true}}};
  async execute(req,res) {
    await requireImportTemplateAccess(this.mysqlDatabase,req);
    res.setHeader("X-Sales-Import-Template-Version","1.0");res.setHeader("Cache-Control","no-store");
    return this.file({buffer:Buffer.from(buildSalesImportTemplate(),"utf8"),fileName:"sales-import-template-1.0.csv",contentType:"text/csv; charset=utf-8"});
  }
}


const positive = { type:"integer", minimum:1 };
export class GetSalesImportTemplateGuideHandler extends BaseRequestHandler {
  static handlerName="getSalesImportTemplateGuide";
  static api={method:"GET",path:"/api/v1/sales-import-templates/current/guide",description:"查閱銷售 CSV 欄位及目前上限",
    authorizationPolicies:GetCurrentSalesImportTemplateHandler.api.authorizationPolicies,
    requestSchema:{params:EMPTY,query:EMPTY,body:EMPTY},
    responseSchema:{200:{type:"object",additionalProperties:false,required:["columns","maxBytes","maxRows","maxOrders"],properties:{
      columns:{type:"array",minItems:17,maxItems:17,items:{type:"object",additionalProperties:false,required:["name","description"],properties:{name:{type:"string"},description:{type:"string"}}}},
      maxBytes:positive,maxRows:positive,maxOrders:positive
    }}}};
  async execute(req) {
    await requireImportTemplateAccess(this.mysqlDatabase,req);
    const {importMaxBytes,importMaxRows,importMaxOrders}=this.services?.config?.sales??defaults;
    return this.response({columns:SALES_CSV_COLUMNS.map(({name,description})=>({name,description})),
      maxBytes:importMaxBytes,maxRows:importMaxRows,maxOrders:importMaxOrders});
  }
}
