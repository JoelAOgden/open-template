import {test,expect,type Page} from '@playwright/test';
import path from 'node:path';

function selectProjectMenuAction(page: Page, action: 'new' | 'open' | 'recent') {
 return page.evaluate(action=>window.dispatchEvent(new CustomEvent('open-template-project',{detail:action})),action);
}

test('desktop File actions open project dialogs and preserve documents across switches',async({page})=>{
 await page.goto('/');
 const projectName=page.getByRole('button',{name:'Rename project',exact:true});
 await expect(projectName).toHaveAttribute('title', /.+/);
 const original=(await projectName.getAttribute('title'))!;
 await projectName.click();
 await expect(page.getByRole('heading',{name:'Rename project',exact:true})).toBeVisible();
 await page.getByRole('button',{name:'Close dialog',exact:true}).click();
 await page.getByRole('button',{name:'Text',exact:true}).click();
 await page.getByPlaceholder('Write…').last().fill('Keep this across project switches.');
 await selectProjectMenuAction(page,'new');
 const dialog=page.getByRole('dialog',{name:'Projects'});
 await expect(dialog.getByRole('heading',{name:'Create new project',exact:true})).toBeVisible();
 await expect(dialog.getByText(original,{exact:true})).toHaveCount(0);
 await dialog.getByLabel('Project name',{exact:true}).fill('second-project');
 await dialog.getByLabel('Project folder path').fill(path.dirname(original));
 await dialog.getByRole('button',{name:'Create project',exact:true}).click();
 await expect(page.getByRole('dialog')).toHaveCount(0);
 await expect(projectName).toContainText('second-project');
 await selectProjectMenuAction(page,'open');
 await expect(dialog.getByRole('heading',{name:'Open project',exact:true})).toBeVisible();
 await expect(dialog.getByText(original,{exact:true})).toHaveCount(0);
 await dialog.getByRole('button',{name:'Close projects',exact:true}).click();
 await selectProjectMenuAction(page,'recent');
 await expect(dialog.getByRole('heading',{name:'Recent projects',exact:true})).toBeVisible();
 await dialog.getByText(original,{exact:true}).click();
 await expect(page.getByPlaceholder('Write…').last()).toHaveValue('Keep this across project switches.');
});

test('no selected project locks the workspace to project setup',async({page})=>{
 let original='';
 await page.route('**/api/projects',async route=>{
   const response=await route.fetch();const data=await response.json();original=data.current.path;
   await route.fulfill({json:{...data,current:null}});
 });
 await page.goto('/');
 await expect(page.getByRole('heading',{name:'Create new project',exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Rename project',exact:true})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Close projects',exact:true})).toHaveCount(0);
 await page.keyboard.press('Escape');
 await expect(page.getByRole('heading',{name:'Create new project',exact:true})).toBeVisible();
 await selectProjectMenuAction(page,'recent');
 const dialog=page.getByRole('dialog',{name:'Projects'});
 await expect(dialog.getByText(original,{exact:true})).toBeVisible();
 await dialog.getByRole('button',{name:'Close projects',exact:true}).click();
 await page.unroute('**/api/projects');
 await page.getByLabel('Project name',{exact:true}).fill('welcome-project');
 await page.getByLabel('Project folder path').fill(path.dirname(original));
 await page.getByRole('button',{name:'Create project',exact:true}).click();
 await expect(page.getByRole('button',{name:'Rename project',exact:true})).toContainText('welcome-project');
});
